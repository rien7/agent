import { describe, expect, test } from "bun:test";
import {
  claudeRuntime,
  codexRuntime,
  type Event,
  piRuntime,
  type Runtime,
} from "@botiverse/oar";
import { installedSessionCapabilities } from "@botiverse/oar/capabilities";
import { scriptedRuntime } from "@botiverse/oar/testing";
import { budgetFor, driftRemedy, planOpening } from "../src/core/index.ts";
import {
  type ContextEngine,
  createContext,
  memoryContextStore,
} from "../src/engine.ts";
import {
  composeInput,
  hostTools,
  oarHost,
  observe,
  onCompaction,
  openingOptions,
  ownedOptions,
  surfaceFromOar,
  traceEvent,
} from "../src/oar.ts";
import { traceSource } from "../src/sources/index.ts";
import { scriptedSource } from "../src/testing.ts";

const installation = {
  status: "available",
  version: "99.0.0",
  source: "path",
  path: "/x",
} as unknown as Parameters<typeof installedSessionCapabilities>[1];
const from = (runtime: Runtime, prefer?: "replace" | "append") =>
  surfaceFromOar({
    runtime,
    declaration: installedSessionCapabilities(runtime, installation),
    ...(prefer ? { prefer } : {}),
  });

describe("surfaceFromOar on real declarations", () => {
  test("claude: append applies at the next compaction; tools only gain", () => {
    const s = from(claudeRuntime);
    expect(s).toMatchObject({
      opening: { mode: "append", refresh: "next_compaction" },
      toolChanges: "additions",
      manualCompaction: true,
    });
    expect(driftRemedy(s)).toBe("refresh_at_compaction");
  });

  test("codex: replace applies at once, append at compaction; tools fixed", () => {
    expect(from(codexRuntime, "replace").opening).toEqual({
      mode: "replace",
      refresh: "immediate",
    });
    expect(from(codexRuntime).opening).toEqual({
      mode: "append",
      refresh: "next_compaction",
    });
    expect(from(codexRuntime).toolChanges).toBe("none");
  });

  test("pi: refresh at once; tools follow fully", () => {
    const s = from(piRuntime);
    expect(s.opening).toEqual({ mode: "append", refresh: "immediate" });
    expect(s.toolChanges).toBe("full");
    expect(driftRemedy(s)).toBe("refresh");
  });

  test("refused options fall back, then disappear", () => {
    const runtime = {
      resumedSessionOptions: {},
      mcpToolsListChanged: undefined,
    } as unknown as Runtime;
    expect(
      surfaceFromOar({
        runtime,
        declaration: { refusedSessionOptions: { appendSystemPrompt: "no" } },
      }).opening,
    ).toEqual({ mode: "replace" });
    expect(
      surfaceFromOar({
        runtime,
        declaration: {
          refusedSessionOptions: {
            appendSystemPrompt: "no",
            systemPrompt: "no",
          },
        },
      }).opening,
    ).toBeUndefined();
  });
});

describe("a scripted session", () => {
  test("the opening option and the composed input reach the runtime; usage is observed", async () => {
    const seen: { input: string; append?: string }[] = [];
    const runtime = scriptedRuntime({
      turn: (t) => {
        seen.push({
          input: t.input,
          ...(t.options.appendSystemPrompt
            ? { append: t.options.appendSystemPrompt }
            : {}),
        });
        t.say("ok");
      },
    });
    const plan = planOpening(
      { opening: { mode: "append" } },
      '<context id="memory.entry">x</context>',
    );
    const session = await runtime.session(
      (await runtime.installation?.()) as never,
      { cwd: process.cwd(), ...openingOptions(plan) },
    );
    try {
      await session.prompt(
        composeInput('<context id="clock.now">t</context>', "你好"),
      );
      await new Promise((r) => setTimeout(r, 50));
      expect(seen).toEqual([
        {
          input: '<context id="clock.now">t</context>\n\n你好',
          append: '<context id="memory.entry">x</context>',
        },
      ]);
      const seenUsage = observe(session);
      expect(seenUsage.window).toBe(200_000);
      expect(seenUsage.tokens).toBeGreaterThan(0);
      // The reported window drives later budgets.
      expect(budgetFor({}, seenUsage).stable).toBe(20_000);
    } finally {
      await session.dispose();
    }
  });
});

describe("events and tools", () => {
  test("onCompaction passes completed compactions only", () => {
    let emit: (e: Event) => void = () => {};
    const got: unknown[] = [];
    const off = onCompaction(
      {
        events: (o) => {
          emit = o;
          return () => {};
        },
      },
      (e) => got.push(e),
    );
    emit({ kind: "compaction_ended", outcome: "failed" } as Event);
    emit({
      kind: "compaction_ended",
      outcome: "completed",
      compactionId: "c1",
    } as Event);
    emit({ kind: "compaction_ended", outcome: "completed" } as Event);
    emit({ kind: "text_delta" } as unknown as Event);
    off();
    expect(got).toEqual([{ compactionId: "c1" }, {}]);
  });

  test("hostTools: JSON results, failures as errors, per-call context", async () => {
    const calls: unknown[] = [];
    const [ok, bad] = hostTools(
      [
        {
          name: "a",
          description: "A",
          inputSchema: { type: "object" },
          call: async (args, ctx: { turn: string }) => {
            calls.push([args, ctx]);
            return { ok: true, value: { n: 1 } };
          },
        },
        {
          name: "b",
          description: "B",
          inputSchema: { type: "object" },
          call: async () => ({
            ok: false,
            error: "not_found",
            detail: { key: "x" },
          }),
        },
      ],
      () => ({ turn: "t1" }),
    );
    const signal = new AbortController().signal;
    expect(await ok?.handler({ q: 1 }, { signal })).toBe('{"n":1}');
    expect(calls).toEqual([[{ q: 1 }, { turn: "t1" }]]);
    expect(await bad?.handler({}, { signal })).toEqual({
      content: [
        { type: "text", text: '{"error":"not_found","detail":{"key":"x"}}' },
      ],
      isError: true,
    });
  });
});

describe("ownership and the trace", () => {
  test("owned memory and scheduling become session options", () => {
    const owns = { memory: true as const, schedule: true as const };
    const decl = (r: Runtime) => installedSessionCapabilities(r, installation);
    // Claude refuses oar's option: its own switch is used.
    expect(ownedOptions(claudeRuntime, decl(claudeRuntime), owns)).toEqual({
      env: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" },
      disallowedTools: [
        "ScheduleWakeup",
        "CronCreate",
        "CronList",
        "CronDelete",
      ],
    });
    // A runtime that takes the option gets it.
    expect(
      ownedOptions({ id: "other" }, { refusedSessionOptions: {} }, owns),
    ).toEqual({ nativeMemoryDefault: "off" });
    expect(
      ownedOptions(piRuntime, decl(piRuntime), owns).disallowedTools,
    ).toBeUndefined();
    expect(ownedOptions(claudeRuntime, decl(claudeRuntime), {})).toEqual({});
    expect(
      ownedOptions(
        claudeRuntime,
        {
          refusedSessionOptions: {
            nativeMemoryDefault: "no",
            env: "no",
            disallowedTools: "no",
          },
        },
        owns,
      ),
    ).toEqual({});
  });

  test("root events become trace events; sub-agents' do not", () => {
    const env = {
      sessionId: "x",
      agentPath: [] as string[],
      seq: 1,
      receivedAt: Date.parse("2026-12-25T10:00:00.000Z"),
    };
    expect(
      traceEvent({
        ...env,
        kind: "tool_call_started",
        callId: "1",
        tool: "mcp",
        toolName: "search",
        input: "{}",
      } as Event),
    ).toEqual({
      kind: "tool_started",
      at: "2026-12-25T10:00:00.000Z",
      callId: "1",
      tool: "search",
      input: "{}",
    });
    expect(
      traceEvent({
        ...env,
        kind: "tool_call_ended",
        callId: "1",
        exitCode: 2,
      } as Event),
    ).toMatchObject({ failed: true });
    expect(
      traceEvent({
        ...env,
        kind: "tool_call_ended",
        callId: "1",
        result: "ok",
      } as Event),
    ).toMatchObject({ failed: false });
    expect(
      traceEvent({
        ...env,
        agentPath: ["child"],
        kind: "text_delta",
        text: "x",
      } as Event),
    ).toBeNull();
    expect(
      traceEvent({
        ...env,
        kind: "turn_started",
        requestId: "r",
        input: "",
      } as Event),
    ).toBeNull();
  });
});

describe("oarHost with a scripted runtime", () => {
  test("open, send, record the todo list, recycle into a session that sees it", async () => {
    const seen: { input: string; append?: string; memory?: string }[] = [];
    const runtime = scriptedRuntime({
      turn: async (t) => {
        seen.push({
          input: t.input,
          ...(t.options.appendSystemPrompt
            ? { append: t.options.appendSystemPrompt }
            : {}),
          ...(t.options.nativeMemoryDefault
            ? { memory: t.options.nativeMemoryDefault }
            : {}),
        });
        await t.tool(
          "TodoWrite",
          JSON.stringify({
            todos: [{ content: "step two", status: "in_progress" }],
          }),
        );
        t.say("working on it");
      },
    });
    const install = (await runtime.installation?.()) as never;
    const host = oarHost({
      runtime,
      installation: install,
      declaration: { refusedSessionOptions: {} },
      options: () => ({ cwd: process.cwd() }),
    });
    host.surface.opening = { mode: "append" };
    let engine: ContextEngine;
    engine = createContext({
      host,
      store: memoryContextStore(),
      owns: { memory: true },
      sources: [
        scriptedSource("memory", {
          blocks: () => [
            {
              id: "memory.index",
              source: "memory",
              delivery: "stable",
              text: "- x",
            },
          ],
        }),
        traceSource({ read: (c) => engine.trace(c) }),
      ],
    });
    try {
      const first = await engine.send("c", { id: "m1", text: "go" });
      for (let i = 0; i < 100 && !(await engine.trace("c"))?.notes.length; i++)
        await new Promise((r) => setTimeout(r, 10));
      expect(seen[0]).toEqual({
        input: "go",
        append: '<context id="memory.index" source="memory">\n- x\n</context>',
        memory: "off",
      });
      expect((await engine.trace("c"))?.plan?.steps).toEqual([
        { text: "step two", state: "active" },
      ]);
      expect(host.observed(first.session).window).toBe(200_000);

      const r = await engine.recycle("c", "switch");
      expect(r.outcome).toBe("done");
      expect(host.live(first.session)).toBeUndefined();
      await engine.send("c", { id: "m2", text: "go on" });
      for (let i = 0; i < 100 && seen.length < 2; i++)
        await new Promise((r) => setTimeout(r, 10));
      expect(seen[1]?.append).toContain("[~] step two");
      expect(seen[1]?.append).toContain("working on it");
    } finally {
      const s = await engine.session("c");
      if (s) await host.close(s);
    }
  });
});
