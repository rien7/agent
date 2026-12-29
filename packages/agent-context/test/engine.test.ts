import { describe, expect, test } from "bun:test";
import { createMemoryIndex } from "@rien7/agent-index";
import type { Block, ContextScope, Surface } from "../src/core/index.ts";
import {
  type ContextEngine,
  type ContextOptions,
  createContext,
  memoryContextStore,
} from "../src/engine.ts";
import {
  type ConversationMessage,
  conversationResolver,
  traceSource,
} from "../src/sources/index.ts";
import { scriptedHost, scriptedSource } from "../src/testing.ts";

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};

function setup(
  surface: Surface = {
    opening: { mode: "append", refresh: "next_compaction" },
    manualCompaction: true,
    window: 128_000,
  },
  extra: Partial<ContextOptions> = {},
) {
  let clock = Date.parse("2026-12-25T10:00:00.000Z");
  const state = { memory: "- likes tea", memoryFails: false, tick: "t0" };
  const messages: ConversationMessage[] = [];
  const host = scriptedHost(surface);
  const store = memoryContextStore();
  const memory = scriptedSource("memory", {
    blocks: () => {
      if (state.memoryFails) throw new Error("memory offline");
      return [
        {
          id: "memory.index",
          source: "memory",
          delivery: "stable",
          text: state.memory,
        },
      ];
    },
  });
  const now = scriptedSource("clock", {
    blocks: (scope: ContextScope): Block[] =>
      scope.opening
        ? []
        : [
            {
              id: "clock.now",
              source: "clock",
              delivery: "turn",
              text: state.tick,
            },
          ],
  });
  let engine: ContextEngine;
  engine = createContext({
    host,
    store,
    owns: { memory: true, schedule: true },
    sources: [memory, now, traceSource({ read: (c) => engine.trace(c) })],
    now: () => new Date(clock).toISOString(),
    ...extra,
  });
  const say = async (id: string, text: string) => {
    messages.push({
      id,
      ref: `chat:message/${id}`,
      from: "person",
      at: new Date(clock).toISOString(),
      text,
    });
    const r = await engine.send("c", { id, text });
    messages.push({
      id: `${id}r`,
      ref: `chat:message/${id}r`,
      from: "agent",
      at: new Date(clock).toISOString(),
      text: `re ${text}`,
    });
    return r;
  };
  return {
    host,
    store,
    engine,
    state,
    messages,
    say,
    advance: (ms: number) => {
      clock += ms;
    },
  };
}

describe("engine: opening and turns", () => {
  test("the first message opens a session from the sources; owned capabilities go to the host", async () => {
    const { host, say } = setup();
    const r = await say("m1", "hello");
    expect(host.opens.length).toBe(1);
    const open = host.opens[0];
    expect(open?.owns).toEqual({ memory: true, schedule: true });
    expect(open?.opening).toEqual({
      kind: "option",
      mode: "append",
      text: '<context id="memory.index" source="memory">\n- likes tea\n</context>',
    });
    expect(r.text).toBe(
      '<context id="clock.now" source="clock">\nt0\n</context>\n\nhello',
    );
    expect(host.sends).toEqual([
      { conversation: "c", session: "s1", messageId: "m1", text: r.text },
    ]);
  });

  test("unchanged turn blocks are not re-sent; a stable change goes once as a delta", async () => {
    const { say, state, engine } = setup();
    await say("m1", "a");
    const second = await say("m2", "b");
    expect(second.text).toBe("b");
    expect(second.packed?.unchanged).toEqual(["clock.now"]);
    state.memory = "- likes tea\n- lives by the sea";
    const third = await say("m3", "c");
    expect(third.text).toContain("@ memory.index\n+ - lives by the sea");
    expect((await say("m4", "d")).text).toBe("d");
    const ledger = await engine.ledger("c");
    expect(ledger?.turns).toBe(4);
  });

  test("a retried message is sent again verbatim", async () => {
    const { engine, host, state } = setup();
    const a = await engine.send("c", { id: "m1", text: "hi" });
    state.tick = "t1";
    const b = await engine.send("c", { id: "m1", text: "hi" });
    expect(b.replayed).toBe(true);
    expect(b.text).toBe(a.text);
    expect(host.sends.map((s) => s.text)).toEqual([a.text, a.text]);
    expect((await engine.ledger("c"))?.turns).toBe(1);
  });

  test("only the newest keepTurns turn records are kept; a kept one still replays", async () => {
    const { engine, store } = setup(undefined, { keepTurns: 2 });
    for (const id of ["m1", "m2", "m3"])
      await engine.send("c", { id, text: id });
    const keys = [...store.data.keys()].filter((k) => k.includes("/turn/"));
    expect(keys.sort()).toEqual(["context/c/turn/m2", "context/c/turn/m3"]);
    expect((await engine.send("c", { id: "m3", text: "m3" })).replayed).toBe(
      true,
    );
  });

  test("images go with the message and with its replay", async () => {
    const { engine, host } = setup();
    const img = { path: "/tmp/a.png", mediaType: "image/png" };
    await engine.send("c", { id: "m1", text: "看", images: [img] });
    await engine.send("c", { id: "m1", text: "看" });
    await engine.send("c", { id: "m2", text: "no image" });
    expect(host.sends.map((s) => s.images ?? null)).toEqual([
      [img],
      [img],
      null,
    ]);
  });

  test("after a compaction what the context held goes again", async () => {
    const { engine, host, say } = setup();
    await say("m1", "a");
    host.sink("s1").compacted();
    await settle();
    expect((await engine.ledger("c"))?.epoch).toBe(1);
    expect((await say("m2", "b")).text).toContain("clock.now");
  });

  test("without an opening option the opening goes with the first message, and after a compaction", async () => {
    const { host, say } = setup({ window: 128_000 });
    expect(host.opens.length).toBe(0);
    const first = await say("m1", "a");
    expect(host.opens[0]?.opening.kind).toBe("first_message");
    expect(first.text.startsWith('<context id="memory.index"')).toBe(true);
    expect((await say("m2", "b")).text).toBe("b");
    host.sink("s1").compacted();
    await settle();
    expect(
      (await say("m3", "c")).text.startsWith('<context id="memory.index"'),
    ).toBe(true);
  });
});

describe("engine: lifecycle", () => {
  test("a large context is compacted once per epoch", async () => {
    const { engine, host, say } = setup();
    await say("m1", "a");
    host.usage.set("s1", { window: 128_000, tokens: 90_000 });
    expect(
      (await engine.idle("c", { kind: "turn_end", queued: true })).decision,
    ).toEqual({ action: "wait", due: "compact" });
    const r = await engine.idle("c", { kind: "turn_end", queued: false });
    expect(r.decision).toEqual({ action: "compact" });
    await settle();
    expect(host.compactions).toEqual(["s1"]);
    expect(
      (await engine.idle("c", { kind: "turn_end", queued: false })).decision,
    ).toEqual({ action: "none" });
  });

  test("a recycle opens a new session carrying where the work was", async () => {
    const { engine, host, say } = setup();
    await say("m1", "build it");
    const sink = host.sink("s1");
    const at = "2026-12-25T10:00:00.000Z";
    sink.record({
      kind: "tool_started",
      at,
      callId: "p",
      tool: "TodoWrite",
      input: JSON.stringify({
        todos: [
          { content: "write code", status: "completed" },
          { content: "run tests", status: "in_progress" },
        ],
      }),
    });
    sink.record({ kind: "tool_ended", at, callId: "p", failed: false });
    sink.record({
      kind: "tool_started",
      at,
      callId: "b",
      tool: "Bash",
      input: '{"command":"bun test"}',
    });
    sink.record({ kind: "tool_ended", at, callId: "b", failed: true });
    sink.record({ kind: "text", at, text: "tests fail in pack" });
    sink.record({ kind: "turn_ended", at });
    for (let i = 0; i < 3; i++) sink.compacted();
    await settle();

    const r = await engine.idle("c", { kind: "turn_end", queued: false });
    expect(r.decision).toEqual({
      action: "recycle",
      reason: "compactions",
      warm: true,
    });
    expect(r.outcome).toBe("done");
    expect(r.session).toBe("s2");
    expect(host.closed).toEqual(["s1"]);
    const opening = host.opens[1]?.opening;
    const text = opening?.kind === "option" ? opening.text : "";
    expect(text).toContain('<context id="memory.index"');
    expect(text).toContain(
      '<context id="trace.plan" source="trace" standing="own" at="2026-12-25T10:00:00.000Z" open="1/2">\n[~] run tests',
    );
    expect(text).toContain("! 10:00:00 Bash bun test");
    expect(text).toContain("tests fail in pack");

    // The old session's late events are ignored; the new one starts clean.
    sink.compacted();
    await settle();
    const ledger = await engine.ledger("c");
    expect(ledger?.session).toBe("s2");
    expect(ledger?.used.compactions).toBe(0);
  });

  test("a recycle whose opening cannot be built keeps the session and is held back", async () => {
    const { engine, host, say, state, advance } = setup();
    await say("m1", "a");
    for (let i = 0; i < 3; i++) host.sink("s1").compacted();
    await settle();
    state.memoryFails = true;
    const r = await engine.idle("c", { kind: "turn_end", queued: false });
    expect(r.outcome).toBe("failed");
    expect(r.session).toBe("s1");
    expect(r.failed).toEqual([{ source: "memory", error: "memory offline" }]);
    state.memoryFails = false;
    advance(60 * 60_000);
    expect((await engine.idle("c", { kind: "tick" })).decision).toEqual({
      action: "none",
    });
    // The host's own request is not held back.
    expect((await engine.recycle("c", "switch")).outcome).toBe("done");
    expect(host.opens.length).toBe(2);
  });

  test("a failed open keeps the session too", async () => {
    const { engine, host, say } = setup();
    await say("m1", "a");
    host.failNextOpen("no runtime");
    const r = await engine.recycle("c", "switch");
    expect(r).toMatchObject({
      outcome: "failed",
      session: "s1",
      failed: "no runtime",
    });
    expect((await engine.ledger("c"))?.recycleFailed).not.toBeNull();
  });

  test("drift is refreshed where the runtime applies a new opening at once", async () => {
    const { engine, host, say, state } = setup({
      opening: { mode: "append", refresh: "immediate" },
      window: 128_000,
    });
    await say("m1", "a");
    state.memory = Array.from(
      { length: 80 },
      (_, i) => `- 第${i}条：一段足够长的中文记忆内容`,
    ).join("\n");
    await say("m2", "b");
    const r = await engine.idle("c", { kind: "turn_end", queued: false });
    expect(r.decision).toEqual({ action: "refresh" });
    expect(host.resumes.length).toBe(1);
    expect(host.resumes[0]?.session).toBe("s1");
    expect(
      (await engine.idle("c", { kind: "turn_end", queued: false })).decision,
    ).toEqual({ action: "none" });
    expect((await say("m3", "c")).text).toBe("c");
  });

  test("a failed source at a turn keeps its stable content out of the delta", async () => {
    const { say, state } = setup();
    await say("m1", "a");
    state.memoryFails = true;
    const r = await say("m2", "b");
    expect(r.failed).toEqual([{ source: "memory", error: "memory offline" }]);
    expect(r.text).toBe("b");
  });
});

describe("engine: references and recall", () => {
  const uuid = "0193f0a0-0000-7000-8000-000000000042";
  const ref = `chat:message/${uuid}`;
  const archive = () => {
    const data = new Map<string, ConversationMessage[]>([
      [
        "c",
        [
          {
            id: uuid,
            ref,
            from: "person",
            at: "2026-12-25T09:00:00.000Z",
            text: "订青岛的酒店",
          },
        ],
      ],
    ]);
    return {
      data,
      versions: async () => new Map([...data].map(([k, v]) => [k, v.length])),
      messages: async (c: string) => data.get(c) ?? [],
      get: async (r: string) => {
        const m = data.get("c")?.find((x) => x.ref === r);
        return m ? { ...m, conversation: "c" } : null;
      },
      find: async (suffix: string) =>
        (data.get("c") ?? [])
          .map((m) => m.ref)
          .filter((r) => r.replaceAll("-", "").endsWith(suffix)),
    };
  };
  const big = scriptedSource("quote", {
    blocks: (scope) =>
      scope.opening
        ? []
        : [
            {
              id: "quote.msg",
              source: "quote",
              delivery: "turn",
              text: "长".repeat(3000),
              summary: "一条很长的消息",
              ref,
            },
          ],
  });

  test("tools exist with resolvers or recall; refs go short; lowered blocks stay retrievable; recall syncs at idle", async () => {
    const a = archive();
    const index = createMemoryIndex();
    const told: import("../src/engine.ts").ContextEvent[] = [];
    const host = scriptedHost({ opening: { mode: "append" }, window: 128_000 });
    const engine = createContext({
      host,
      store: memoryContextStore(),
      sources: [big],
      resolvers: [
        conversationResolver({ archive: a, kinds: ["chat:message"] }),
      ],
      recall: { index, archive: a },
      aliases: { m: "chat:message" },
      observe: (e) => told.push(e),
    });
    expect(engine.tools?.map((t) => t.name)).toEqual([
      "context_resolve",
      "context_search",
      "context_read",
    ]);
    const r = await engine.send("c", { id: "m1", text: "hi" });
    expect(r.text).toBe(
      '<context id="quote.msg" source="quote" ref="m:0000000042" level="summary">一条很长的消息</context>\n\nhi',
    );
    const ledger = await engine.ledger("c");
    expect(ledger?.entries[0]).toMatchObject({
      id: "quote.msg",
      level: "summary",
      retrievable: true,
    });
    // Still held: not sent again while unchanged.
    expect((await engine.send("c", { id: "m2", text: "again" })).text).toBe(
      "again",
    );

    expect(
      await engine.resolve("m:0000000042", { conversation: "c" }),
    ).toMatchObject({ ok: true, card: { text: "订青岛的酒店" } });

    await engine.idle("c", { kind: "turn_end", queued: false });
    await settle();
    const hits = await index.search({ text: "青岛", limit: 5 });
    expect(hits.map((h) => h.chunkId)).toEqual([uuid]);
    expect(await engine.sync()).toEqual({ upserted: [], removed: [] });
    // A sync that changed something is told; one that did not is not.
    expect(told.filter((e) => e.kind === "synced")).toEqual([
      { kind: "synced", at: expect.any(String), upserted: 1, removed: 0 },
    ]);
    const sent = told.find((e) => e.kind === "sent");
    expect(sent?.kind === "sent" && sent.pack?.omitted).toEqual([
      {
        id: "quote.msg",
        source: "quote",
        delivery: "turn",
        level: "summary",
        retrievable: true,
        ref: "m:0000000042",
      },
    ]);
  });

  test("without resolvers there are no tools, and a lowered block is not held", async () => {
    const host = scriptedHost({ opening: { mode: "append" }, window: 128_000 });
    const engine = createContext({
      host,
      store: memoryContextStore(),
      sources: [big],
    });
    expect(engine.tools).toBeUndefined();
    expect(await engine.sync()).toBeNull();
    const r = await engine.send("c", { id: "m1", text: "hi" });
    expect(r.text).toContain(`ref="${ref}" level="summary"`);
    expect((await engine.ledger("c"))?.entries[0]?.retrievable).toBe(false);
    expect(await engine.resolve(ref, { conversation: "c" })).toEqual({
      ok: false,
      error: "unknown_kind",
    });
  });
});

describe("the session in a source's scope", () => {
  test("the same through compactions, recycles that fail and resumes that rename it; another in a new one", async () => {
    const scopes: ContextScope[] = [];
    const host = scriptedHost({
      opening: { mode: "append", refresh: "next_compaction" },
      window: 128_000,
    });
    const store = memoryContextStore();
    const boot = () =>
      createContext({
        host,
        store,
        sources: [
          scriptedSource("s", {
            blocks: (scope) => {
              scopes.push(scope);
              return [];
            },
          }),
        ],
      });
    let n = 0;
    const told = async (what: () => Promise<unknown>) => {
      scopes.splice(0);
      await what();
      return scopes.map((x) => (x.opening ? "opening" : x.session));
    };
    const say = (e: ContextEngine) => () =>
      e.send("c", { id: `m${++n}`, text: "hi" });
    const one = boot();
    expect(await told(say(one))).toEqual(["opening", "s1"]);
    expect(scopes[0]?.session).toBeUndefined();
    await one.compacted("c");
    expect(await told(say(one))).toEqual(["s1"]);
    // An opening alone does not say that the session is another.
    host.failNextOpen("no");
    expect(await told(() => one.recycle("c", "switch"))).toEqual(["opening"]);
    expect(await told(say(one))).toEqual(["s1"]);
    // Resumed after a restart under another id, it is still the one it was.
    host.holds = (s) => s === "s1-again";
    host.resume = async () => "s1-again";
    const two = boot();
    expect(await told(say(two))).toEqual(["s1", "s1"]);
    expect(await two.session("c")).toBe("s1-again");
    expect(await told(say(two))).toEqual(["s1"]);
    host.holds = () => true;
    await two.recycle("c", "switch");
    expect(await told(say(two))).toEqual(["s2"]);
  });
});

describe("a recorded session this process does not hold", () => {
  const surface: Surface = {
    opening: { mode: "append", refresh: "next_compaction" },
    window: 128_000,
  };
  /** A host that holds only what it opened or resumed: a process of its own. */
  const processHost = (resume: boolean) => {
    const host = scriptedHost(surface, { resume });
    const held = new Set<string>();
    const open = host.open;
    host.open = async (r) => {
      const id = await open(r);
      held.add(id);
      return id;
    };
    const again = host.resume;
    if (again)
      host.resume = async (r) => {
        await again(r);
        held.add(r.session);
      };
    host.holds = (id) => held.has(id);
    return host;
  };

  test.each([
    [true, "is resumed"],
    [false, "is replaced by a new one"],
  ] as const)("with resume %p it %s", async (resume) => {
    const store = memoryContextStore();
    const first = processHost(resume);
    const a = createContext({ host: first, store, sources: [] });
    await a.send("c", { id: "m1", text: "hello" });
    const session = first.sends[0]?.session;
    expect(session).toBeDefined();

    // The next process: same store, a host that holds nothing yet.
    const second = processHost(resume);
    const b = createContext({ host: second, store, sources: [] });
    await b.send("c", { id: "m2", text: "again" });
    const sent = second.sends[0]?.session;
    if (resume) {
      expect(second.resumes.map((r) => r.session)).toEqual([session as string]);
      expect(sent).toBe(session as string);
    } else {
      expect(second.opens).toHaveLength(1);
      expect(sent).toBe(second.opens[0]?.session as string);
    }
    expect(await b.session("c")).toBe(sent as string);
  });
});

describe("engine: observe", () => {
  const watched = () => {
    const events: import("../src/engine.ts").ContextEvent[] = [];
    const s = setup(undefined, { observe: (e) => events.push(e) });
    return { ...s, events, kinds: () => events.map((e) => e.kind) };
  };

  test("opening and sends say what was packed, skipped and sent", async () => {
    const { say, state, events } = watched();
    await say("m1", "a");
    const opened = events.find((e) => e.kind === "opened");
    expect(opened).toMatchObject({
      conversation: "c",
      session: "s1",
      reason: "new",
      warm: false,
      trigger: "m1",
      plan: "option",
      failed: [],
    });
    if (opened?.kind !== "opened") throw new Error("no opening");
    expect(opened.pack.placed).toEqual([
      expect.objectContaining({
        id: "memory.index",
        source: "memory",
        delivery: "stable",
        level: "full",
        text: "- likes tea",
      }),
    ]);
    expect(opened.text).toContain("- likes tea");
    const first = events.find((e) => e.kind === "sent");
    expect(first).toMatchObject({
      messageId: "m1",
      replayed: false,
      opening: false,
      images: 0,
      failed: [],
    });
    if (first?.kind !== "sent") throw new Error("no send");
    expect(first.pack?.placed.map((p) => p.id)).toEqual(["clock.now"]);
    expect(first.text.endsWith("a")).toBe(true);
    expect(first.budget?.turn).toBeGreaterThan(0);

    state.memory = "- likes tea\n- lives by the sea";
    state.memoryFails = false;
    await say("m2", "b");
    const second = events.filter((e) => e.kind === "sent")[1];
    if (second?.kind !== "sent") throw new Error("no second send");
    expect(second.pack?.unchanged).toEqual(["clock.now"]);
    expect(second.drift).toMatchObject({ changes: 1, sent: true });
  });

  test("a failed source, a replay and compactions are told", async () => {
    const { engine, host, state, events } = watched();
    await engine.send("c", { id: "m1", text: "hi" });
    await engine.send("c", { id: "m1", text: "hi" });
    const replay = events.filter((e) => e.kind === "sent")[1];
    expect(replay).toMatchObject({ replayed: true, pack: null });
    state.memoryFails = true;
    await engine.send("c", { id: "m2", text: "x" });
    const failed = events.filter((e) => e.kind === "sent")[2];
    expect(failed).toMatchObject({
      failed: [{ source: "memory", error: "memory offline" }],
    });
    host.sink("s1").compacted();
    await settle();
    expect(events.at(-1)).toMatchObject({ kind: "compacted", session: "s1" });
  });

  test("idle decisions, recycles and failed openings are told", async () => {
    const { engine, host, state, events } = watched();
    await engine.send("c", { id: "m1", text: "hi" });
    await engine.idle("c", { kind: "turn_end", queued: false });
    expect(events.find((e) => e.kind === "decided")).toMatchObject({
      event: "turn_end",
      decision: { action: "none" },
      outcome: "none",
      session: "s1",
      next: "s1",
    });
    state.memoryFails = true;
    await engine.recycle("c", "switch");
    expect(events.filter((e) => e.kind === "open_failed")[0]).toMatchObject({
      reason: "recycle",
      failed: [{ source: "memory", error: "memory offline" }],
    });
    expect(events.at(-1)).toMatchObject({
      kind: "decided",
      event: "host",
      outcome: "failed",
    });
    state.memoryFails = false;
    host.failNextOpen("no room");
    await engine.recycle("c", "switch");
    expect(events.filter((e) => e.kind === "open_failed")[1]).toMatchObject({
      failed: "no room",
    });
    await engine.recycle("c", "switch");
    expect(events.filter((e) => e.kind === "opened").at(-1)).toMatchObject({
      reason: "recycle",
      warm: true,
      previous: "s1",
    });
    expect(events.at(-1)).toMatchObject({
      kind: "decided",
      outcome: "done",
      session: "s1",
      next: "s2",
    });
  });

  test("onRecord hears the runtime's events alone, with no observer; one that throws changes nothing", async () => {
    const heard: unknown[] = [];
    const s = setup(undefined, {
      onRecord: (e, of) => {
        heard.push([of.session, e.kind]);
        throw new Error("listener down");
      },
    });
    await s.engine.send("c", { id: "m1", text: "hi" });
    const session = (await s.engine.session("c")) as string;
    const at = "2026-12-25T10:00:00.000Z";
    const sink = s.host.sink(session);
    sink.record({ kind: "tool_started", at, callId: "1", tool: "Read" });
    expect(heard).toEqual([[session, "tool_started"]]);
    await settle();
    expect(Object.keys((await s.engine.trace("c"))?.open ?? {})).toEqual(["1"]);
  });

  test("runtime events are told as recorded; a throwing observer changes nothing", async () => {
    const events: import("../src/engine.ts").ContextEvent[] = [];
    const { engine, host } = setup(undefined, {
      observe: (e) => {
        events.push(e);
        throw new Error("observer down");
      },
    });
    const r = await engine.send("c", { id: "m1", text: "hi" });
    expect(r.session).toBe("s1");
    host
      .sink("s1")
      .record({ kind: "tool_started", at: "t", callId: "x", tool: "Read" });
    // Told as the runtime said it, before the trace is stored: in order with the runtime's other events.
    expect(events.at(-1)).toMatchObject({ kind: "recorded" });
    await settle();
    expect(events.at(-1)).toMatchObject({
      kind: "recorded",
      session: "s1",
      event: { kind: "tool_started", callId: "x", tool: "Read" },
    });
    expect((await engine.trace("c"))?.open.x?.tool).toBe("Read");
  });
});

describe("engine: limits relative to the window, and what is part of a message", () => {
  test("sources are told the window: the surface's, then what the runtime reports", async () => {
    const seen: (number | undefined)[] = [];
    const { host, say } = setup(undefined, {
      sources: [
        scriptedSource("probe", {
          blocks: (scope) => {
            seen.push(scope.window);
            return [];
          },
        }),
      ],
    });
    const r = await say("m1", "hello");
    host.usage.set(r.session, { window: 32_000 });
    await say("m2", "again");
    expect([...new Set(seen)]).toEqual([128_000, 32_000]);
  });

  test("a whole block goes once, past the turn's cap, and does not use up the epoch", async () => {
    const text = "word ".repeat(20_000);
    let asked = true;
    const { engine, say } = setup(undefined, {
      sources: [
        scriptedSource("asked", {
          blocks: () =>
            asked
              ? [
                  {
                    id: "asked.text",
                    source: "asked",
                    delivery: "once",
                    key: "asked:1",
                    text,
                    whole: true,
                  },
                ]
              : [],
        }),
      ],
    });
    expect((await say("m1", "do it")).text).toContain(text);
    expect((await engine.ledger("c"))?.used.tokens).toBe(0);
    expect((await say("m2", "more")).text).toBe("more");
    asked = false;
    // A retry says the same again.
    expect((await engine.send("c", { id: "m1", text: "" })).text).toContain(
      text,
    );
  });
});
