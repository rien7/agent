import { describe, expect, test } from "bun:test";
import {
  type Block,
  type ContextScope,
  held,
  type Surface,
  stableDeltaId,
} from "../src/core/index.ts";
import {
  type ContextEvent,
  type ContextOptions,
  createContext,
  memoryContextStore,
} from "../src/engine.ts";
import { type ScriptedHost, scriptedHost } from "../src/testing.ts";

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};
const NOTES = "- likes tea";

/**
 * One host "process" over a store: it holds only the sessions it opened or
 * resumed. Its sources: stable `rules`, and `notes` as a turn block.
 */
function setup(
  options: {
    surface?: Surface;
    store?: ReturnType<typeof memoryContextStore>;
    state?: { rules: string; notes: string; fails: boolean };
    extra?: Partial<ContextOptions>;
  } = {},
) {
  const state = options.state ?? {
    rules: "be kind",
    notes: NOTES,
    fails: false,
  };
  const store = options.store ?? memoryContextStore();
  const host = scriptedHost(
    options.surface ?? {
      opening: { mode: "append", refresh: "next_compaction" },
      window: 128_000,
    },
  );
  const holds = new Set<string>();
  const { open, resume } = host;
  host.open = async (r) => {
    const id = await open(r);
    holds.add(id);
    return id;
  };
  host.resume = async (r) => {
    const id = (await resume?.(r)) || r.session;
    holds.add(id);
    return id;
  };
  host.holds = (id) => holds.has(id);
  const events: ContextEvent[] = [];
  let clock = Date.parse("2026-12-25T10:00:00.000Z");
  const engine = createContext({
    host,
    store,
    sources: [
      {
        id: "rules",
        blocks: async () => {
          if (state.fails) throw new Error("rules offline");
          return [
            {
              id: "rules",
              source: "rules",
              delivery: "stable",
              text: state.rules,
            },
          ];
        },
      },
      {
        id: "notes",
        blocks: async (scope: ContextScope): Promise<Block[]> =>
          scope.opening
            ? [
                {
                  id: "brief",
                  source: "notes",
                  delivery: "opening",
                  text: "earlier: hello",
                },
              ]
            : [
                {
                  id: "notes",
                  source: "notes",
                  delivery: "turn",
                  text: state.notes,
                },
              ],
      },
    ],
    now: () => new Date(clock).toISOString(),
    observe: (e) => events.push(e),
    ...options.extra,
  });
  const say = async (id: string, text = id) =>
    (await engine.send("c", { id, text })).text;
  return {
    engine,
    host,
    store,
    state,
    events,
    say,
    lose: (id: string) => holds.delete(id),
    advance: (ms: number) => {
      clock += ms;
      return new Date(clock).toISOString();
    },
  };
}
const waiting = (host: ScriptedHost) => {
  host.waits = true;
};

describe("a message is held once its turn starts", () => {
  test("the next message carries the same again while the first one waits", async () => {
    const { engine, host, say } = setup();
    waiting(host);
    const r = await engine.send("c", { id: "m1", text: "a" });
    expect(r.pending).toBe(true);
    expect(await say("m2")).toContain(NOTES);
    await engine.commit("c", "m1");
    expect(held((await engine.ledger("c")) as never).turn.has("notes")).toBe(
      true,
    );
    expect(await say("m3")).toBe("m3");
    expect((await engine.ledger("c"))?.turns).toBe(1);
  });

  test("a message the model never got takes nothing with it, whenever that is known", async () => {
    const { engine, host, say, state } = setup();
    waiting(host);
    await say("m1");
    state.rules = "be brief";
    // Sent before anyone knew that m1 fails.
    const second = await say("m2");
    expect(second).toContain(NOTES);
    expect(second).toContain("+ be brief");
    await engine.withdraw("c", "m1");
    await engine.withdraw("c", "m2");
    const third = await say("m3");
    expect(third).toContain(NOTES);
    expect(third).toContain("+ be brief");
    await engine.commit("c", "m3");
    expect(await say("m4")).toBe("m4");
  });

  test("a turn that already started can be taken back", async () => {
    const { engine, say, state } = setup();
    await say("m1");
    state.rules = "one";
    await say("m2");
    state.rules = "two";
    expect(await say("m3")).toContain("+ two");
    // The runtime rolled m3 back: the model was last told of `one`.
    await engine.withdraw("c", "m3");
    state.rules = "one";
    expect(await say("m4")).toBe("m4");
    state.rules = "two";
    expect(await say("m5")).toContain("+ two");
  });

  test("withdrawn and sent again under its id, it is packed anew", async () => {
    const { engine, host, say, state } = setup();
    waiting(host);
    await say("m1");
    await engine.withdraw("c", "m1");
    state.notes = "- likes coffee";
    const again = await engine.send("c", { id: "m1", text: "m1" });
    expect(again.replayed).toBe(false);
    expect(again.text).toContain("coffee");
  });

  test("a send that throws leaves nothing held; the retry sends the same text and is then held", async () => {
    const { engine, host, say } = setup();
    host.failNext("send", new Error("not taken"));
    await expect(engine.send("c", { id: "m1", text: "a" })).rejects.toThrow(
      "not taken",
    );
    expect((await engine.ledger("c"))?.pending).toEqual([]);
    expect((await engine.ledger("c"))?.entries).toEqual([]);
    const r = await engine.send("c", { id: "m1", text: "a" });
    expect(r.replayed).toBe(true);
    expect(r.text).toContain(NOTES);
    expect(await say("m2")).toBe("m2");
  });

  test("an older content on its way does not let a newer one be skipped", async () => {
    const { engine, host, say, state } = setup();
    await say("m1");
    waiting(host);
    state.notes = "- moved";
    await say("m2");
    state.notes = NOTES;
    // m1 has it, but m2 will come after it with something else.
    expect(await say("m3")).toContain(NOTES);
    await engine.commit("c", "m2");
    await engine.commit("c", "m3");
    expect(await say("m4")).toBe("m4");
  });

  test("a compaction before its turn does not take a waiting message", async () => {
    const { engine, host, say } = setup();
    waiting(host);
    await say("m1");
    await engine.compacted("c");
    await engine.commit("c", "m1");
    expect(await say("m2")).toBe("m2");
    await engine.compacted("c");
    expect(await say("m3")).toContain(NOTES);
  });

  test("the session's sink says the same; a replaced session's is ignored", async () => {
    const { engine, host, say } = setup();
    waiting(host);
    await say("m1");
    const old = host.sink("s1");
    old.started("m1");
    await settle();
    expect(await say("m2")).toBe("m2");
    old.withdrawn("m1");
    await settle();
    expect(await say("m3")).toContain(NOTES);
    await engine.recycle("c", "switch");
    old.started("m3");
    await settle();
    expect((await engine.ledger("c"))?.turns).toBe(0);
  });

  test("what happened to it is told", async () => {
    const { engine, host, say, events } = setup();
    waiting(host);
    await say("m1");
    await say("m2");
    await engine.commit("c", "m1");
    await engine.withdraw("c", "m2");
    await engine.withdraw("c", "never sent");
    expect(
      events.flatMap((e) =>
        e.kind === "sent"
          ? [[e.kind, e.messageId, e.pending]]
          : e.kind === "committed" || e.kind === "withdrawn"
            ? [[e.kind, e.messageId]]
            : [],
      ),
    ).toEqual([
      ["sent", "m1", true],
      ["sent", "m2", true],
      ["committed", "m1"],
      ["withdrawn", "m2"],
    ]);
  });
});

describe("a crash on the way", () => {
  test("before the turn starts: the next process sends it again", async () => {
    const a = setup();
    waiting(a.host);
    await a.say("m1");
    const saved = a.store.data.get("context/c") as {
      ledger: { pending: unknown[]; entries: unknown[] };
    };
    expect(saved.ledger.pending).toHaveLength(1);
    expect(saved.ledger.entries).toEqual([]);

    const b = setup({ store: a.store, state: a.state });
    expect(await b.say("m2")).toContain(NOTES);
    // The dead process's message starts nothing here.
    await b.engine.commit("c", "m1");
    expect((await b.engine.ledger("c"))?.turns).toBe(1);
  });

  test("also with a host that does not say what it holds", async () => {
    const a = setup();
    waiting(a.host);
    await a.say("m1");
    const b = setup({ store: a.store, state: a.state });
    delete b.host.holds;
    expect((await b.engine.ledger("c"))?.pending).toEqual([]);
    await b.engine.commit("c", "m1");
    expect(await b.say("m2")).toContain(NOTES);
    expect((await b.engine.ledger("c"))?.turns).toBe(1);
  });

  test("while the host sends: it is pending on disk before the host has it", async () => {
    const a = setup();
    let onDisk: unknown;
    const { send } = a.host;
    a.host.send = async (r) => {
      onDisk = structuredClone(a.store.data.get("context/c"));
      return send(r);
    };
    await a.say("m1");
    expect(onDisk).toMatchObject({
      ledger: { entries: [], pending: [{ messageId: "m1" }] },
    });
  });

  test("after a restart nothing delivered counts as held: a compaction may have gone unseen", async () => {
    const a = setup();
    await a.say("m1");
    expect(await a.say("m2")).toBe("m2");
    const b = setup({ store: a.store, state: a.state });
    expect(await b.say("m3")).toContain(NOTES);
    expect(await b.say("m4")).toBe("m4");
    // The same process closing and resuming a session saw everything: nothing goes again.
    b.lose("s1");
    expect(await b.say("m5")).toBe("m5");
    expect(b.host.resumes).toHaveLength(2);
  });

  test("a state saved before there were pending messages is read", async () => {
    const a = setup();
    await a.say("m1");
    const saved = a.store.data.get("context/c") as {
      ledger: { pending?: unknown };
    };
    delete saved.ledger.pending;
    expect((await a.engine.ledger("c"))?.pending).toEqual([]);
    expect(await a.say("m2")).toBe("m2");
  });
});

describe("only the engine writes its state", () => {
  test("what is learned while a session resumes is not overwritten", async () => {
    const { engine, host, say, lose } = setup();
    waiting(host);
    await say("m1");
    lose("s1");
    let go = () => {};
    const slow = new Promise<void>((r) => {
      go = r;
    });
    const { resume } = host;
    host.resume = async (r) => {
      await slow;
      return resume?.(r);
    };
    const opening = engine.open("c");
    const taken = engine.withdraw("c", "m1");
    await settle();
    go();
    await Promise.all([opening, taken]);
    expect((await engine.ledger("c"))?.pending).toEqual([]);
    expect(await say("m2")).toContain(NOTES);
  });
});

describe("a stable change that changes back", () => {
  test("to an earlier one: it is told again", async () => {
    const { say, state } = setup();
    await say("m1");
    state.rules = "one";
    expect(await say("m2")).toContain("+ one");
    state.rules = "two";
    expect(await say("m3")).toContain("+ two");
    state.rules = "one";
    expect(await say("m4")).toContain("+ one");
    expect(await say("m5")).toBe("m5");
  });

  test("to the opening: the model is told that nothing differs", async () => {
    const { engine, host, say, state } = setup();
    await say("m1");
    state.rules = "one";
    await say("m2");
    state.rules = "be kind";
    const back = await say("m3");
    expect(back).toContain(`id="${stableDeltaId}"`);
    expect(back).toContain("= opening");
    expect(await say("m4")).toBe("m4");
    // Also when the message that told the change is still on its way.
    waiting(host);
    state.rules = "two";
    await say("m5");
    state.rules = "be kind";
    expect(await say("m6")).toContain("= opening");
    // After a compaction there is nothing left to take back.
    await engine.compacted("c");
    await engine.withdraw("c", "m5");
    await engine.withdraw("c", "m6");
    expect(await say("m7")).not.toContain("= opening");
  });

  test("while its source cannot be read, what was told stands", async () => {
    const extras = { text: "", fails: false };
    const { state, say } = setup({
      extra: {
        sources: [
          {
            id: "rules",
            blocks: async () => [
              {
                id: "rules",
                source: "rules",
                delivery: "stable",
                text: state.rules,
              },
            ],
          },
          {
            id: "extras",
            blocks: async () => {
              if (extras.fails) throw new Error("offline");
              return extras.text
                ? [
                    {
                      id: "extra",
                      source: "extras",
                      delivery: "stable",
                      text: extras.text,
                    },
                  ]
                : [];
            },
          },
        ],
      },
    });
    await say("m1");
    // Not told of anything: another source's change is.
    extras.fails = true;
    state.rules = "be brief";
    expect(await say("m2")).toContain("+ be brief");
    extras.fails = false;
    // A block that was not in the opening.
    extras.text = "be early";
    expect(await say("m3")).toContain("+ be early");
    extras.fails = true;
    expect(await say("m4")).toBe("m4");
    state.rules = "be kind";
    expect(await say("m5")).toBe("m5");
    extras.fails = false;
    const back = await say("m6");
    expect(back).toContain("+ be early");
    expect(back).not.toContain("be brief");
    extras.text = "";
    expect(await say("m7")).toContain("= opening");
  });

  test("a resume whose opening applies at once starts over", async () => {
    const { say, state, lose } = setup({
      surface: {
        opening: { mode: "append", refresh: "immediate" },
        window: 128_000,
      },
    });
    await say("m1");
    state.rules = "one";
    await say("m2");
    lose("s1");
    expect(await say("m3")).toBe("m3");
    state.rules = "be kind";
    expect(await say("m4")).toContain("+ be kind");
  });
});

describe("a resume that fails", () => {
  test("keeps the session when the error says nothing about it, and gives the error itself", async () => {
    const { engine, host, say, lose } = setup();
    host.gone = (_, e) => (e as Error).message === "no such session";
    await say("m1");
    lose("s1");
    const error = new Error("the runtime did not start");
    host.failNext("resume", error);
    const failed = await engine
      .send("c", { id: "m2", text: "m2" })
      .catch((e: Error) => e);
    expect((failed as Error).cause).toBe(error);
    expect(await engine.session("c")).toBe("s1");
    expect(await say("m2")).toBe("m2");
    expect(host.opens).toHaveLength(1);

    lose("s1");
    host.failNext("resume", new Error("no such session"));
    expect(await say("m3")).toContain(NOTES);
    expect(await engine.session("c")).toBe("s2");
  });

  test("a source that cannot be read keeps the session too", async () => {
    const { engine, host, say, state, lose } = setup();
    await say("m1");
    lose("s1");
    state.fails = true;
    await expect(engine.open("c")).rejects.toThrow("rules offline");
    state.fails = false;
    expect(await engine.open("c")).toBe("s1");
    expect(host.opens).toHaveLength(1);
    expect((await engine.idle("c", { kind: "tick" })).decision).toEqual({
      action: "none",
    });
  });

  test("a new session that could not open leaves nothing due once the old one is back", async () => {
    const { engine, host, say, lose } = setup();
    await say("m1");
    lose("s1");
    host.failNextOpen("no room");
    const r = await engine.recycle("c", "restart");
    expect(r).toMatchObject({ outcome: "failed", failed: "no room" });
    expect((r.error as Error).message).toBe("no room");
    expect(await engine.open("c")).toBe("s1");
    expect((await engine.idle("c", { kind: "tick" })).decision).toEqual({
      action: "none",
    });
  });

  test("a first session is not opened without a required source", async () => {
    const { engine, host, state } = setup({ extra: { required: ["rules"] } });
    state.fails = true;
    const failed = await engine.open("c").catch((e: Error) => e);
    expect(((failed as Error).cause as Error).message).toBe("rules offline");
    expect(host.opens).toHaveLength(0);
    expect(await engine.session("c")).toBeNull();
    expect(() => setup({ extra: { required: ["nobody"] } })).toThrow("nobody");
  });

  test("a session may come back under another id", async () => {
    const { engine, host, say, lose } = setup();
    await say("m1");
    host.sink("s1").record({
      kind: "tool_started",
      at: "t",
      callId: "x",
      tool: "Read",
    });
    await settle();
    lose("s1");
    const { resume } = host;
    host.resume = async (r) => {
      await resume?.(r);
      return "s1-again";
    };
    expect(await engine.open("c")).toBe("s1-again");
    expect((await engine.ledger("c"))?.session).toBe("s1-again");
    expect((await engine.trace("c"))?.open.x?.tool).toBe("Read");
    // Its events are its own under the new name.
    host.sink("s1").compacted();
    await settle();
    expect((await engine.ledger("c"))?.epoch).toBe(1);
  });
});

describe("a session from before the engine", () => {
  test("is taken over as opened with the stable context as it stands", async () => {
    const { engine, host, say, state } = setup();
    expect(await engine.adopt("c", "older")).toBe(true);
    expect(await engine.adopt("c", "another")).toBe(false);
    expect(await say("m1")).toContain(NOTES);
    expect(host.opens).toHaveLength(0);
    expect(host.resumes.map((r) => r.session)).toEqual(["older"]);
    state.rules = "one";
    expect(await say("m2")).toContain("+ one");
  });

  test("its idle time goes on from its last turn", async () => {
    const { engine, host, advance } = setup({
      extra: { policy: { coldIdleMs: 60_000, coldTokens: 500 } },
    });
    host.usage.set("older", { tokens: 600 });
    await engine.adopt("c", "older", { lastTurnAt: advance(0) });
    const tick = () => engine.idle("c", { kind: "tick" });
    expect((await tick()).decision).toEqual({ action: "none" });
    advance(60_000);
    expect((await tick()).decision).toMatchObject({ reason: "cold" });
  });
});

describe("opening blocks with the first message", () => {
  const extra = { openingBlocks: "first_message" } as const;

  test("go once in front of the first turn that starts, not into the opening", async () => {
    const { engine, host, say } = setup({ extra });
    waiting(host);
    const first = await say("m1");
    const opening = host.opens[0]?.opening;
    expect(opening?.kind === "option" && opening.text).not.toContain("earlier");
    expect(first).toContain("earlier: hello");
    await engine.withdraw("c", "m1");
    expect(await say("m2")).toContain("earlier: hello");
    await engine.commit("c", "m2");
    expect(await say("m3")).toBe("m3");
    await engine.compacted("c");
    expect(await say("m4")).not.toContain("earlier");
  });

  test("survive a resume before the first message, and a turn taken back", async () => {
    const { engine, say, lose } = setup({ extra });
    await engine.open("c");
    lose("s1");
    expect(await say("m1")).toContain("earlier: hello");
    await engine.withdraw("c", "m1");
    expect(await say("m2")).toContain("earlier: hello");
  });
});

describe("limits in tokens", () => {
  const long = "word ".repeat(20_000);

  test("without a limit nothing is lowered or left out, and the session goes on", async () => {
    const { engine, say, state, events } = setup({
      extra: {
        limits: {
          stable: Number.POSITIVE_INFINITY,
          turnCap: Number.POSITIVE_INFINITY,
          turnTotal: Number.POSITIVE_INFINITY,
          drift: 1000,
        },
        policy: { compactions: Number.POSITIVE_INFINITY },
      },
    });
    state.notes = long;
    expect(await say("m1")).toContain(long);
    for (let i = 0; i < 5; i++) await engine.compacted("c");
    const idle = () => engine.idle("c", { kind: "turn_end", queued: false });
    expect((await idle()).decision).toEqual({ action: "none" });
    const sent = events.find((e) => e.kind === "sent");
    expect(sent?.kind === "sent" && sent.budget).toBeUndefined();
    state.rules = long;
    await say("m2");
    expect((await idle()).decision).toMatchObject({ reason: "drift" });
  });

  test("cold counts from the end of the last turn, past a size in tokens", async () => {
    const { engine, host, say, advance } = setup({
      extra: { policy: { coldIdleMs: 60_000, coldTokens: 500 } },
    });
    await say("m1");
    host.usage.set("s1", { tokens: 600 });
    const at = advance(3_600_000);
    host.sink("s1").record({ kind: "turn_ended", at });
    await settle();
    const tick = () => engine.idle("c", { kind: "tick" });
    advance(30_000);
    expect((await tick()).decision).toEqual({ action: "none" });
    advance(30_000);
    expect((await tick()).decision).toMatchObject({ reason: "cold" });
  });
});
