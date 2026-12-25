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
  composeInput,
  hostTools,
  observe,
  onCompaction,
  openingOptions,
  surfaceFromOar,
} from "../src/oar.ts";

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
