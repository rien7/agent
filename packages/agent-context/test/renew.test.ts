/** A turn that outgrew the context goes on in a new session (`engine.renew`). */
import { describe, expect, test } from "bun:test";
import {
  applyTrace,
  type Block,
  type ContextScope,
  openTrace,
  type Surface,
  TRACE_CALLS,
  type TraceEvent,
  traceRead,
  traceTurn,
} from "../src/core/index.ts";
import {
  type ContextEngine,
  type ContextEvent,
  type ContextOptions,
  createContext,
  memoryContextStore,
} from "../src/engine.ts";
import { traceSource } from "../src/sources/index.ts";
import { scriptedHost, scriptedSource } from "../src/testing.ts";

const APPEND: Surface = {
  opening: { mode: "append", refresh: "next_compaction" },
  manualCompaction: true,
  window: 128_000,
};
const at = "2026-12-29T10:00:00.000Z";
const call = (id: string, input?: unknown, failed = false): TraceEvent[] => [
  {
    kind: "tool_started",
    at,
    callId: id,
    tool: `tool-${id}`,
    ...(input === undefined ? {} : { input: JSON.stringify(input) }),
  },
  { kind: "tool_ended", at, callId: id, failed },
];
const end: TraceEvent = { kind: "turn_ended", at };

function setup(extra: Partial<ContextOptions> = {}, surface = APPEND) {
  const host = scriptedHost(surface);
  const store = extra.store ?? memoryContextStore();
  const events: ContextEvent[] = [];
  const state = { memory: "- likes tea", fails: false, tick: "t0" };
  const openings: ContextScope["opening"][] = [];
  const boot = () => {
    const engine: ContextEngine = createContext({
      host,
      store,
      sources: [
        scriptedSource("memory", {
          blocks: (scope): Block[] => {
            if (scope.opening) openings.push(scope.opening);
            if (state.fails) throw new Error("memory offline");
            return [
              {
                id: "memory.index",
                source: "memory",
                delivery: "stable",
                text: state.memory,
              },
            ];
          },
        }),
        scriptedSource("clock", {
          blocks: (scope): Block[] =>
            scope.opening
              ? []
              : [
                  {
                    id: "clock.now",
                    source: "clock",
                    delivery: "turn",
                    text: state.tick,
                  },
                  {
                    id: "tip",
                    source: "clock",
                    delivery: "once",
                    text: "a tip",
                  },
                ],
        }),
        traceSource({ read: (c) => engine.trace(c) }),
      ],
      now: () => at,
      observe: (e) => events.push(e),
      ...extra,
    });
    return engine;
  };
  const engine = boot();
  const tell = async (list: TraceEvent[], e = engine) => {
    for (const x of list) await e.record("c", x);
  };
  const opened = () => {
    const o = host.opens.at(-1)?.opening;
    return o?.kind === "option" ? o.text : "";
  };
  return { host, store, events, state, engine, boot, tell, opened, openings };
}

/** One turn that ended well, then one that made calls and overflowed. */
async function overflowed(r: ReturnType<typeof setup>, calls: TraceEvent[]) {
  await r.engine.send("c", { id: "m1", text: "first" });
  await r.tell([...call("old", { command: "ls" }), end]);
  await r.engine.send("c", { id: "m2", text: "second" });
  await r.tell([...calls, end]);
}

describe("the turn a trace keeps", () => {
  const run = (events: TraceEvent[], t = openTrace("c", "s1")) =>
    events.reduce(applyTrace, t);
  const begun = (id = "m", again = false) =>
    traceTurn(openTrace("c", "s1"), id, again);

  test("every call with how it ended; one with no known field shows its input", () => {
    const t = run(
      [
        ...call("1", { command: "npm test\nmore" }),
        ...call("2", { to: "x", text: "y" }, true),
        ...call("3", {}),
        { kind: "tool_started", at, callId: "4", tool: "late" },
        { kind: "tool_input", at, callId: "4", input: '{\n  "to": "z"\n}' },
      ],
      begun(),
    );
    expect(t.turn).toEqual({
      id: "m",
      calls: [
        {
          callId: "1",
          at,
          session: "s1",
          tool: "tool-1",
          detail: "npm test",
          state: "done",
        },
        {
          callId: "2",
          at,
          session: "s1",
          tool: "tool-2",
          detail: '{"to":"x","text":"y"}',
          state: "failed",
        },
        { callId: "3", at, session: "s1", tool: "tool-3", state: "done" },
        {
          callId: "4",
          at,
          session: "s1",
          tool: "late",
          detail: '{"to":"z"}',
          state: "started",
        },
      ],
    });
  });

  test("sent again it keeps its calls; another turn starts empty; calls past the limit are counted", () => {
    const ended = run([...call("1"), end], begun());
    expect(ended.turn?.ended).toBe(true);
    const again = traceTurn(ended, "m", true);
    expect(again.turn).toEqual({ id: "m", calls: ended.turn?.calls ?? [] });
    expect(traceTurn(ended, "n", false).turn).toEqual({ id: "n", calls: [] });
    const many = run(
      Array.from({ length: TRACE_CALLS + 2 }, (_, i) => call(`${i}`)).flat(),
      begun(),
    );
    expect(many.turn?.calls).toHaveLength(TRACE_CALLS);
    expect(many.turn?.more).toBe(2);
  });

  test("it is known to miss calls when they are gone, were cut off, or came after its end", () => {
    expect(begun("m", true).turn?.partial).toBe(true);
    const cut = run(call("1"), begun());
    expect(traceRead(cut).turn?.partial).toBe(true);
    const ended = run([end], cut);
    expect(traceRead(ended)).toBe(ended);
    expect(run(call("2"), ended).turn).toMatchObject({ partial: true });
    expect(run(call("2"), ended).turn?.calls).toHaveLength(1);
  });
});

describe("engine: a turn that goes on in a new session", () => {
  test("its session opens with everything the turn did, and the message goes again with what that session lacks", async () => {
    const r = setup();
    await overflowed(r, [
      ...call("a", { command: "make" }),
      ...call("b", { x: 1 }, true),
      { kind: "tool_started", at, callId: "c", tool: "tool-c" },
    ]);
    const first = r.host.sends.at(-1)?.text;
    expect(first).toBe("second");
    r.state.tick = "t1";
    expect(await r.engine.renew("c", "m2")).toEqual({
      ok: true,
      session: "s2",
    });
    expect(r.host.closed).toEqual(["s1"]);
    expect(r.openings.at(-1)).toEqual({
      reason: "recycle",
      warm: true,
      previous: "s1",
      resend: "m2",
    });
    const text = r.opened();
    expect(text).toContain("- likes tea");
    expect(text).toContain(
      '<context id="trace.turn" source="trace" standing="record" calls="3" failed="1" unsure="1">',
    );
    expect(text).toContain("✓ 10:00:00 tool-a make\n");
    expect(text).toContain('! 10:00:00 tool-b {"x":1}\n');
    expect(text).toContain("? 10:00:00 tool-c\n");
    expect(text).toContain("Do not repeat these");
    expect(r.events.at(-1)).toMatchObject({
      kind: "decided",
      event: "host",
      decision: { action: "recycle", reason: "overflow", warm: true },
      outcome: "done",
      session: "s1",
      next: "s2",
    });

    const again = await r.engine.send("c", { id: "m2", text: "not this" });
    expect(again.replayed).toBe(true);
    expect(again.session).toBe("s2");
    // The new session had neither the clock nor the tip.
    expect(again.text).toContain("t1");
    expect(again.text).toContain("a tip");
    expect(again.text.endsWith("\n\nsecond")).toBe(true);
    // What it was told is held: the next message does not say it again.
    await r.tell([end]);
    expect((await r.engine.send("c", { id: "m3", text: "third" })).text).toBe(
      "third",
    );
    // In the session it went to, it is sent as it was.
    expect((await r.engine.send("c", { id: "m2", text: "" })).text).toBe(
      again.text,
    );
  });

  test("what the recorded message carried goes once; a stale opening of the old session does not", async () => {
    const r = setup({}, { window: 128_000 });
    const one = await r.engine.send("c", {
      id: "m1",
      text: "hello",
      images: [{ path: "/tmp/a.png" }],
    });
    expect(one.text).toContain("- likes tea");
    await r.tell([...call("a", { command: "make" }), end]);
    r.state.memory = "- likes coffee";
    r.state.tick = "t1";
    expect(await r.engine.renew("c", "m1")).toMatchObject({ ok: true });
    const { text, session } = await r.engine.send("c", { id: "m1", text: "" });
    expect(session).toBe("s2");
    expect(text).not.toContain("- likes tea");
    expect(text.split("- likes coffee")).toHaveLength(2);
    expect(text).toContain("✓ 10:00:00 tool-a make");
    // The message has its clock and the tip in it already.
    expect(text.split("a tip")).toHaveLength(2);
    expect(text).toContain("t0");
    expect(text).not.toContain("t1");
    expect(text.endsWith("hello")).toBe(true);
    expect(r.host.sends.at(-1)?.images).toEqual([{ path: "/tmp/a.png" }]);
    // The record is of what went now: one opening, and all it carried counts.
    const record = (await r.store.get("context/c/turn/m1")) as {
      blocks: { id: string }[];
    };
    const ids = record.blocks.map((b) => b.id);
    expect(new Set(ids).size).toBe(ids.length);
    const [before, after] = r.events.flatMap((e) =>
      e.kind === "sent" ? [e.budget?.turn ?? 0] : [],
    );
    expect(after).toBeLessThan(before ?? 0);
  });

  test("a new session that did nothing yet is not replaced: the input itself is too large", async () => {
    const r = setup();
    await r.engine.send("c", { id: "m1", text: "huge" });
    await r.tell([end]);
    expect(await r.engine.renew("c", "m1")).toMatchObject({
      ok: false,
      why: "fresh",
    });
    expect(r.host.opens).toHaveLength(1);
    expect(r.host.closed).toEqual([]);
    expect(await r.engine.session("c")).toBe("s1");
    // Nor is the one the turn was moved to, when it fails there at once.
    await r.engine.send("c", { id: "m1", text: "huge" });
    await r.tell([...call("a"), end]);
    expect(await r.engine.renew("c", "m1")).toMatchObject({ ok: true });
    await r.engine.send("c", { id: "m1", text: "huge" });
    await r.tell([end]);
    expect(await r.engine.renew("c", "m1")).toMatchObject({ why: "fresh" });
  });

  test("a turn without calls in a session that held more moves, with no list", async () => {
    const r = setup();
    await overflowed(r, []);
    expect(await r.engine.renew("c", "m2")).toMatchObject({ ok: true });
    expect(r.opened()).not.toContain("trace.turn");
    expect(r.opened()).toContain("tool-old ls");
  });

  test("the list does not compete with the rest of the opening; another recycle has none", async () => {
    const r = setup({ limits: { stable: 200 } });
    r.state.memory = "- likes tea\n".repeat(60);
    await overflowed(r, call("a", { command: "make" }));
    expect(await r.engine.renew("c", "m2")).toMatchObject({ ok: true });
    expect(r.opened()).toContain("✓ 10:00:00 tool-a make");
    await r.engine.send("c", { id: "m2", text: "" });
    await r.tell([...call("b"), end]);
    await r.engine.recycle("c", "switch");
    expect(r.host.opens).toHaveLength(3);
    expect(r.opened()).not.toContain("trace.turn");
  });

  test("the block names its message and is outside the budget; its words can be the host's", async () => {
    const trace = [...call("a"), end].reduce(
      applyTrace,
      traceTurn(openTrace("c", "s1"), "m", false),
    );
    const source = traceSource({
      read: async () => trace,
      turnText: { before: "BEFORE", after: "AFTER" },
    });
    const opening = { reason: "recycle" as const, warm: true, previous: "s1" };
    const [block] = await source.blocks({
      conversation: "c",
      now: at,
      opening: { ...opening, resend: "m" },
    });
    expect(block).toMatchObject({
      turn: "m",
      whole: true,
      text: "BEFORE\n✓ 10:00:00 tool-a\nAFTER",
    });
  });

  test("the turn's calls are not told twice: the actions are those before it", async () => {
    let clock = 0;
    const r = setup();
    const later = (list: TraceEvent[]) =>
      list.map((e) => ({ ...e, at: `2026-12-29T1${++clock}:00:00.000Z` }));
    await r.engine.send("c", { id: "m1", text: "first" });
    await r.tell(later([...call("old", { command: "ls" }), end]));
    await r.engine.send("c", { id: "m2", text: "second" });
    await r.tell(later([...call("a", { command: "make" }), end]));
    await r.engine.renew("c", "m2");
    expect(r.opened().split("tool-old ls")).toHaveLength(2);
    expect(r.opened().split("tool-a make")).toHaveLength(2);
  });

  test("refused when the calls may not all be known", async () => {
    // A host that reports nothing.
    const quiet = setup();
    await quiet.engine.send("c", { id: "m1", text: "a" });
    await quiet.engine.send("c", { id: "m2", text: "b" });
    expect(await quiet.engine.renew("c", "m2")).toMatchObject({
      why: "unrecorded",
    });
    expect(await quiet.engine.renew("other", "m2")).toMatchObject({
      why: "unrecorded",
    });
    // Another message's turn.
    const other = setup();
    await overflowed(other, call("a"));
    expect(await other.engine.renew("c", "m1")).toMatchObject({
      why: "unrecorded",
    });
    // A send whose turn begins later: the calls until then are not told apart.
    const queued = setup();
    await queued.engine.send("c", { id: "m1", text: "a" });
    queued.host.waits = true;
    await queued.engine.send("c", { id: "m2", text: "b" });
    await queued.tell([...call("a"), end]);
    expect(await queued.engine.renew("c", "m2")).toMatchObject({
      why: "unrecorded",
    });
    expect(quiet.host.opens.length + other.host.opens.length).toBe(2);
  });

  test("a process that ended during the turn took calls with it: refused, also when an earlier send of it was stored whole", async () => {
    for (const earlier of [false, true]) {
      const r = setup({ traceMs: 60_000, after: () => () => {} });
      await r.engine.send("c", { id: "m1", text: "a" });
      await r.tell([end]);
      await r.engine.send("c", { id: "m2", text: "b" });
      if (earlier) {
        await r.tell([...call("a"), end]);
        await r.engine.send("c", { id: "m2", text: "b" });
      }
      await r.tell(call("lost"));
      // The process ends here.
      const next = r.boot();
      await next.send("c", { id: "m2", text: "b" });
      await r.tell([...call("b"), end], next);
      expect(await next.renew("c", "m2")).toMatchObject({ why: "unrecorded" });
      expect(r.host.opens).toHaveLength(1);
    }
  });

  test("refused when the list cannot be shown in full", async () => {
    // No source gives it.
    const none = setup({ sources: [] });
    await overflowed(none, call("a"));
    const refused = await none.engine.renew("c", "m2");
    expect(refused).toMatchObject({ ok: false, why: "unlisted" });
    // Larger than what a session opens with.
    const small = setup({ limits: { stable: 40 } });
    await overflowed(
      small,
      Array.from({ length: 40 }, (_, i) =>
        call(`${i}`, { command: "x".repeat(100) }),
      ).flat(),
    );
    expect(await small.engine.renew("c", "m2")).toMatchObject({
      why: "unlisted",
    });
    // More calls than are kept.
    const many = setup();
    await overflowed(
      many,
      Array.from({ length: TRACE_CALLS + 1 }, (_, i) => call(`${i}`)).flat(),
    );
    expect(await many.engine.renew("c", "m2")).toMatchObject({
      why: "unlisted",
    });
    for (const r of [none, small, many]) {
      expect(r.host.opens).toHaveLength(1);
      expect(await r.engine.session("c")).toBe("s1");
    }
  });

  test("refused, with the session as it was, when the new one cannot be opened", async () => {
    const r = setup();
    await overflowed(r, call("a"));
    r.state.fails = true;
    expect(await r.engine.renew("c", "m2")).toMatchObject({ why: "failed" });
    r.state.fails = false;
    r.host.failNextOpen("no capacity");
    const refused = await r.engine.renew("c", "m2");
    expect(refused).toMatchObject({ why: "failed" });
    if (!refused.ok) expect(refused.reason).toContain("no capacity");
    expect(r.host.closed).toEqual([]);
    expect(await r.engine.session("c")).toBe("s1");
    // Nothing keeps it from being tried again.
    expect(await r.engine.renew("c", "m2")).toMatchObject({ ok: true });
  });

  test("a restart before the message went: the next session is told too; after it, the session is resumed", async () => {
    const r = setup();
    await overflowed(r, call("a", { command: "make" }));
    await r.engine.renew("c", "m2");
    r.host.holds = () => false;
    const next = r.boot();
    const sent = await next.send("c", { id: "m2", text: "" });
    expect(r.host.resumes).toEqual([]);
    expect(sent.session).toBe("s3");
    expect(r.opened()).toContain("tool-a make");
    await r.tell([end], next);
    await r.boot().send("c", { id: "m3", text: "x" });
    expect(r.host.resumes.map((x) => x.session)).toEqual(["s3"]);
  });
});
