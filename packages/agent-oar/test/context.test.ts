import { describe, expect, test } from "bun:test";
import {
  claudeRuntime,
  codexRuntime,
  type Event,
  piRuntime,
  ResumeCwdError,
  type Runtime,
  SessionNotFoundError,
  type SessionOptions,
  SessionUnavailableError,
  UnsupportedOptionError,
} from "@botiverse/oar";
import { installedSessionCapabilities } from "@botiverse/oar/capabilities";
import { scriptedRuntime } from "@botiverse/oar/testing";
import {
  type ContextEngine,
  createContext,
  memoryContextStore,
} from "@rien7/agent-context";
import { budgetFor, driftRemedy, planOpening } from "@rien7/agent-context/core";
import { traceSource } from "@rien7/agent-context/sources";
import { scriptedSource } from "@rien7/agent-context/testing";
import {
  composeInput,
  connect,
  inputOf,
  oarHost,
  observe,
  onCompaction,
  openingOptions,
  ownedOptions,
  resumeGone,
  surfaceFromOar,
  traceEvent,
} from "../src/context.ts";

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
  test("onCompaction passes the root session's completed compactions only", () => {
    let emit: (e: Event) => void = () => {};
    const got: unknown[] = [];
    const off = onCompaction(
      {
        id: "root",
        events: (o) => {
          emit = o;
          return () => {};
        },
      },
      (e) => got.push(e),
    );
    const at = { agentPath: [], sessionId: "root", seq: 0, receivedAt: 0 };
    emit({ ...at, kind: "compaction_ended", outcome: "failed" } as Event);
    emit({
      ...at,
      kind: "compaction_ended",
      outcome: "completed",
      compactionId: "c1",
    } as Event);
    emit({ ...at, kind: "compaction_ended", outcome: "completed" } as Event);
    // A child session's compaction is its own context's.
    emit({
      ...at,
      sessionId: "child",
      kind: "compaction_ended",
      outcome: "completed",
    } as Event);
    emit({ ...at, kind: "text_delta" } as unknown as Event);
    off();
    expect(got).toEqual([{ compactionId: "c1" }, {}]);
  });

  test("connect records the root session's words, tools and compactions, not a child session's", () => {
    let emit: (e: Event) => void = () => {};
    const recorded: unknown[] = [];
    let compacted = 0;
    const off = connect(
      {
        id: "root",
        events: (o: (e: Event) => void) => {
          emit = o;
          return () => {};
        },
        rawEvents: () => () => {},
      } as never,
      {
        record: (e: { kind: string }) => recorded.push(e.kind),
        compacted: () => {
          compacted++;
        },
      } as never,
    );
    const env = (sessionId: string) => ({
      agentPath: [],
      sessionId,
      seq: 0,
      receivedAt: 0,
    });
    emit({ ...env("child"), kind: "text_delta", text: "pong" } as Event);
    emit({
      ...env("child"),
      kind: "tool_call_started",
      callId: "1",
      tool: "x",
    } as Event);
    emit({
      ...env("child"),
      kind: "compaction_ended",
      outcome: "completed",
    } as Event);
    emit({ ...env("root"), kind: "text_delta", text: "done" } as Event);
    emit({
      ...env("root"),
      kind: "compaction_ended",
      outcome: "completed",
    } as Event);
    off();
    expect(recorded).toEqual(["text"]);
    expect(compacted).toBe(1);
    expect(
      traceEvent(
        { ...env("child"), kind: "text_delta", text: "x" } as Event,
        "root",
      ),
    ).toBeNull();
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

describe("oarHost: an accepted input the runtime drops", () => {
  test.each(["inputId", "requestId"] as const)(
    "named by its %s, it is withdrawn: what it carried goes again",
    async (by) => {
      let emit: (e: unknown) => void = () => {};
      const observers = new Set<(e: Event) => void>();
      emit = (e) => {
        for (const o of observers)
          o({
            agentPath: [],
            sessionId: "s",
            receivedAt: 0,
            ...(e as object),
          } as unknown as Event);
      };
      const ids: { inputId: string; requestId: string }[] = [];
      const session = {
        id: "s",
        events: (o: (e: Event) => void) => {
          observers.add(o);
          return () => observers.delete(o);
        },
        rawEvents: () => () => {},
        prompt: async (input: string, o: { inputId: string }) => {
          const requestId = `r${ids.length}`;
          ids.push({ inputId: o.inputId, requestId });
          emit({ kind: "turn_started", requestId, input });
          return { kind: "accepted" };
        },
        contextUsage: () => ({ value: null }),
        dispose: async () => {},
      };
      const host = oarHost({
        runtime: { id: "x", session: async () => session } as never,
        installation: {} as never,
        declaration: { refusedSessionOptions: {} },
        options: () => ({ cwd: process.cwd() }),
      });
      const engine = createContext({
        host,
        store: memoryContextStore(),
        sources: [
          scriptedSource("notes", {
            blocks: () => [
              { id: "notes", source: "notes", delivery: "turn", text: "- x" },
            ],
          }),
        ],
      });
      const say = async (id: string) =>
        (await engine.send("c", { id, text: id })).text;
      expect(await say("m1")).toContain("- x");
      expect(await say("m2")).toBe("m2");
      const dropped = { kind: "input_dropped", reason: "turn_interrupted" };
      // A child session's input is not ours.
      emit({ ...dropped, sessionId: "child", [by]: ids[0]?.[by] });
      expect(await say("m3")).toBe("m3");
      emit({ ...dropped, [by]: ids[0]?.[by] });
      expect(await say("m4")).toContain("- x");
    },
  );
});

/** Session ids across played runtimes: one runtime's new session is never another's. */
let playedIds = 0;

/** A runtime the test plays: each open is recorded; `refuse` says what an open throws. */
function playedRuntime(
  refuse: (options: SessionOptions) => unknown = () => null,
  images = true,
) {
  const opens: SessionOptions[] = [];
  const prompts: { text: string; images?: unknown }[] = [];
  const runtime = {
    id: "x",
    session: async (_: unknown, options: SessionOptions) => {
      opens.push(options);
      const error = refuse(options);
      if (error) throw error;
      const id = options.resume ?? `s${++playedIds}`;
      return {
        id,
        capabilities: { images },
        events: () => () => {},
        rawEvents: () => () => {},
        prompt: async (text: string, o: { images?: unknown }) => {
          prompts.push({ text, ...(o.images ? { images: o.images } : {}) });
          return { kind: "accepted" };
        },
        contextUsage: () => ({ value: null }),
        dispose: async () => {},
      };
    },
  };
  return { runtime: runtime as never, opens, prompts };
}

const playedHost = (
  played: ReturnType<typeof playedRuntime>,
  refused: SessionOptions extends never ? never : Record<string, unknown> = {},
) =>
  oarHost({
    runtime: played.runtime,
    installation: {} as never,
    declaration: { refusedSessionOptions: refused as never },
    options: () => ({ cwd: process.cwd() }),
  });

describe("oarHost: a resume that fails", () => {
  const native = { method: "x", native: {} };
  test("gone only when the runtime does not keep the session, or cannot be asked again", () => {
    expect(resumeGone(new SessionNotFoundError("s", "no such", native))).toBe(
      true,
    );
    for (const reason of ["archived", "in_use"] as const)
      expect(
        resumeGone(
          new SessionUnavailableError("s", reason, { reason, ...native }),
        ),
      ).toBe(false);
    const cwd = (reason: "listing_unavailable" | "not_listed") =>
      new ResumeCwdError("cwd", {
        sessionId: "s",
        requestedCwd: "/a",
        reason,
      });
    expect(resumeGone(cwd("listing_unavailable"))).toBe(false);
    expect(resumeGone(cwd("not_listed"))).toBe(true);
    expect(resumeGone(new UnsupportedOptionError("model", "no"))).toBe(true);
    expect(resumeGone(new Error("crashed"))).toBe(true);
    expect(resumeGone("crashed")).toBe(true);
  });

  test("after a restart: a session held elsewhere is kept and tried again; one the runtime lost is replaced", async () => {
    const store = memoryContextStore();
    const first = playedHost(playedRuntime());
    const before = createContext({ host: first, store, sources: [] });
    const { session } = await before.send("c", { id: "m1", text: "one" });

    // Another controller holds it: the call fails, the session stays recorded.
    let held = true;
    const again = playedRuntime((o) =>
      o.resume && held
        ? new SessionUnavailableError(o.resume, "in use", {
            reason: "in_use",
            method: "x",
            native: {},
          })
        : null,
    );
    const host = playedHost(again);
    const after = createContext({ host, store, sources: [] });
    await expect(after.send("c", { id: "m2", text: "two" })).rejects.toThrow(
      `could not resume session ${session}`,
    );
    expect(await after.session("c")).toBe(session);
    // Let go of: the next call resumes the same session.
    held = false;
    expect((await after.send("c", { id: "m3", text: "three" })).session).toBe(
      session,
    );
    expect(again.opens.map((o) => o.resume)).toEqual([session, session]);

    // Gone from the runtime: a new session takes its place.
    const lost = playedRuntime((o) =>
      o.resume ? new SessionNotFoundError(o.resume, "gone", native) : null,
    );
    const third = createContext({ host: playedHost(lost), store, sources: [] });
    const next = await third.send("c", { id: "m4", text: "four" });
    expect(next.session).not.toBe(session);
    expect(lost.opens.map((o) => o.resume)).toEqual([session, undefined]);
  });
});

describe("oarHost: an opening option the runtime refuses at open", () => {
  const opening = {
    kind: "option",
    mode: "append",
    text: "RULES",
  } as const;
  const request = (conversation: string) => ({
    conversation,
    opening,
    owns: {},
    sink: { record() {}, compacted() {}, withdrawn() {} },
  });

  test("goes in the other option, then and at every later open", async () => {
    const played = playedRuntime((o) =>
      o.appendSystemPrompt !== undefined
        ? new UnsupportedOptionError("appendSystemPrompt", "not this version")
        : null,
    );
    const host = playedHost(played);
    await host.open(request("a") as never);
    await host.open(request("b") as never);
    expect(
      played.opens.map((o) => [o.appendSystemPrompt, o.systemPrompt]),
    ).toEqual([
      ["RULES", undefined],
      [undefined, "RULES"],
      [undefined, "RULES"],
    ]);
  });

  test("fails with the runtime's error when the other is refused too, or the refusal is another option's", async () => {
    const both = playedRuntime(
      (o) =>
        new UnsupportedOptionError(
          o.appendSystemPrompt !== undefined
            ? "appendSystemPrompt"
            : "systemPrompt",
          "no",
        ),
    );
    await expect(playedHost(both).open(request("a") as never)).rejects.toThrow(
      UnsupportedOptionError,
    );
    expect(both.opens).toHaveLength(2);
    const declared = playedRuntime(
      () => new UnsupportedOptionError("appendSystemPrompt", "no"),
    );
    await expect(
      playedHost(declared, { systemPrompt: { reason: "x" } }).open(
        request("a") as never,
      ),
    ).rejects.toThrow("no");
    expect(declared.opens).toHaveLength(1);
    const other = playedRuntime(
      () => new UnsupportedOptionError("model", "no model"),
    );
    await expect(playedHost(other).open(request("a") as never)).rejects.toThrow(
      "no model",
    );
    expect(other.opens).toHaveLength(1);
  });
});

describe("oarHost: images", () => {
  test("a session that takes none gets their paths after the text", async () => {
    const image = { path: "/tmp/a.png", mediaType: "image/png" } as const;
    expect(inputOf("hi", [image], true)).toEqual({
      text: "hi",
      images: [image],
    });
    expect(inputOf("hi", [image], false).text).toBe(
      "hi\n\n(Images with this message, as files: /tmp/a.png)",
    );
    expect(inputOf("", [image], false, (p) => `files ${p}`)).toEqual({
      text: "files /tmp/a.png",
    });
    expect(inputOf("hi", [], false)).toEqual({ text: "hi" });

    for (const takes of [true, false]) {
      const played = playedRuntime(undefined, takes);
      const engine = createContext({
        host: playedHost(played),
        store: memoryContextStore(),
        sources: [],
      });
      await engine.send("c", { id: "m1", text: "see", images: [image] });
      expect(played.prompts[0]).toEqual(
        takes
          ? { text: "see", images: [image] }
          : { text: "see\n\n(Images with this message, as files: /tmp/a.png)" },
      );
    }
  });
});
