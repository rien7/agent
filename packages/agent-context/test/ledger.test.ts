import { describe, expect, test } from "bun:test";
import {
  type Block,
  decide,
  deltaBlock,
  deriveContextBudget,
  held,
  type Ledger,
  ledgerFromJson,
  ledgerToJson,
  markRecycle,
  openLedger,
  packTurn,
  recordCompaction,
  recordResume,
  recordTurn,
  type Surface,
  stableDelta,
  stableSnapshot,
} from "../src/core/index.ts";

const b = (
  id: string,
  delivery: Block["delivery"],
  text: string,
  extra: Partial<Block> = {},
): Block => ({
  id,
  source: id.split(".")[0] as string,
  delivery,
  text,
  ...extra,
});
const at = (min: number) =>
  new Date(Date.UTC(2026, 11, 25, 12, min)).toISOString();
const stable0 = stableSnapshot([
  b("memory.entry", "stable", "- 住在杭州\n- 喜欢绿茶"),
]);
const budget = deriveContextBudget();
const immediate: Surface = {
  opening: { mode: "append", refresh: "immediate" },
};
const atCompaction: Surface = {
  opening: { mode: "append", refresh: "next_compaction" },
};

/** One turn: pack against the ledger, then record what went out. */
const turn = (
  ledger: Ledger,
  blocks: Block[],
  messageId: string,
  minute: number,
  resolvable = true,
) => {
  const packed = packTurn(blocks, {
    budget: budget.turnCap,
    resolvable,
    held: held(ledger),
  });
  return {
    packed,
    ledger: recordTurn(ledger, {
      messageId,
      at: at(minute),
      delivered: packed.delivered,
      tokens: packed.tokens,
      resolvable,
    }),
  };
};

describe("ledger with pack", () => {
  const clock = (m: number) =>
    b("clock.now", "turn", `12:${m}`, { priority: 100 });
  const page = b("page.context", "turn", "在看：日程");
  const notice = b("memory.notice", "once", "用户删了一行");

  test("unchanged turn blocks and delivered once keys are not re-sent; changes are", () => {
    let l = openLedger("s1", stable0);
    const t1 = turn(l, [clock(1), page, notice], "m1", 1);
    expect(t1.packed.placed.map((p) => p.block.id)).toEqual([
      "clock.now",
      "page.context",
      "memory.notice",
    ]);
    l = t1.ledger;
    const t2 = turn(l, [clock(2), page, notice], "m2", 2);
    expect(t2.packed.placed.map((p) => p.block.id)).toEqual(["clock.now"]);
    expect(t2.packed.unchanged).toEqual(["page.context"]);
    expect(t2.packed.already).toEqual(["memory.notice"]);
    l = t2.ledger;
    const t3 = turn(
      l,
      [clock(3), b("page.context", "turn", "在看：账本")],
      "m3",
      3,
    );
    expect(t3.packed.placed.map((p) => p.block.id)).toEqual([
      "clock.now",
      "page.context",
    ]);
    expect(
      t3.ledger.entries.filter((e) => e.id === "page.context").length,
    ).toBe(1);
    expect(t3.ledger.turns).toBe(3);
  });

  test("a compaction voids everything: the next turn sends it again", () => {
    let l = turn(
      openLedger("s1", stable0),
      [clock(1), page, notice],
      "m1",
      1,
    ).ledger;
    l = recordCompaction(l);
    expect(l.epoch).toBe(1);
    expect(l.used).toEqual({ tokens: 0, compactions: 1 });
    const t = turn(l, [clock(2), page, notice], "m2", 2);
    expect(t.packed.placed.map((p) => p.block.id)).toEqual([
      "clock.now",
      "page.context",
      "memory.notice",
    ]);
  });

  test("a retry keeps the first record", () => {
    const l = turn(openLedger("s1", stable0), [clock(1)], "m1", 1).ledger;
    const again = recordTurn(l, {
      messageId: "m1",
      at: at(9),
      delivered: [],
      tokens: 999,
      resolvable: true,
    });
    expect(again).toBe(l);
  });

  test("lowered blocks count as held only when the model can fetch them", () => {
    const events = b("trigger.events", "turn", "长".repeat(3000), {
      summary: "很多事件",
      ref: "agent:rule/1",
    });
    const fetchable = turn(
      openLedger("s1", stable0),
      [events],
      "m1",
      1,
      true,
    ).ledger;
    expect(held(fetchable).turn.has("trigger.events")).toBe(true);
    const lossy = turn(
      openLedger("s1", stable0),
      [events],
      "m1",
      1,
      false,
    ).ledger;
    expect(held(lossy).turn.has("trigger.events")).toBe(false);
  });

  test("persists through JSON", () => {
    let l = turn(openLedger("s1", stable0), [clock(1), notice], "m1", 1).ledger;
    l = recordResume(
      l,
      atCompaction,
      stableSnapshot([b("memory.entry", "stable", "- 住在上海")]),
    );
    const back = ledgerFromJson(JSON.parse(JSON.stringify(ledgerToJson(l))));
    expect(back).toEqual(l);
    expect(back.opening.pending?.get("memory.entry")).toBe("- 住在上海");
  });
});

describe("stable delta as a once block", () => {
  const changed = stableSnapshot([
    b("memory.entry", "stable", "- 住在上海\n- 喜欢绿茶\n- 养了一只猫"),
  ]);

  test("removed lines first, then added; keyed by the whole delta", () => {
    const d = deltaBlock(stableDelta(stable0, changed), { budget: 1000 });
    expect(d?.complete).toBe(true);
    expect(d?.block.text).toBe(
      "@ memory.entry\n- - 住在杭州\n+ - 住在上海\n+ - 养了一只猫",
    );
    expect(d?.block.key).toMatch(/^stable-delta@/);
    expect(
      deltaBlock(stableDelta(stable0, stable0), { budget: 1000 }),
    ).toBeNull();
  });

  test("over budget: removals are kept, the rest is incomplete", () => {
    const d = deltaBlock(stableDelta(stable0, changed), { budget: 12 });
    expect(d?.complete).toBe(false);
    expect(d?.block.text).toContain("- - 住在杭州");
    expect(d?.block.text).not.toContain("养了一只猫");
    // The key is the whole delta's, so the full one later is the same occurrence.
    expect(d?.block.key).toBe(
      deltaBlock(stableDelta(stable0, changed), { budget: 1000 })?.block.key,
    );
  });

  test("an incomplete delta makes a recycle due", () => {
    const l = recordTurn(openLedger("s1", stable0), {
      messageId: "m1",
      at: at(1),
      delivered: [],
      tokens: 10,
      resolvable: true,
      deltaComplete: false,
    });
    expect(l.recycle).toEqual({ reason: "drift_overflow", since: at(1) });
  });

  test("opening state: immediate refresh resets the drift; deferred waits for a compaction", () => {
    let l = recordResume(openLedger("s1", stable0), immediate, changed);
    expect(stableDelta(l.opening.active, changed).changes).toEqual([]);
    l = recordResume(openLedger("s1", stable0), atCompaction, changed);
    expect(stableDelta(l.opening.active, changed).changes.length).toBe(1);
    l = recordCompaction(l);
    expect(stableDelta(l.opening.active, changed).changes).toEqual([]);
  });
});

describe("decide", () => {
  const none = { changes: [], driftTokens: 0 };
  const big = { changes: [], driftTokens: budget.drift };
  const base = openLedger("s1", stable0);
  const ended = { kind: "turn_end", at: at(5), queued: false } as const;

  test("nothing due", () => {
    expect(
      decide({
        event: ended,
        ledger: base,
        surface: immediate,
        budget,
        drift: none,
      }),
    ).toEqual({ action: "none" });
  });

  test("drift: refresh where it applies at once, recycle otherwise", () => {
    expect(
      decide({
        event: ended,
        ledger: base,
        surface: immediate,
        budget,
        drift: big,
      }),
    ).toEqual({ action: "refresh" });
    for (const surface of [atCompaction, {}]) {
      expect(
        decide({ event: ended, ledger: base, surface, budget, drift: big }),
      ).toEqual({
        action: "recycle",
        reason: "drift",
        warm: true,
      });
    }
  });

  test("queued input waits for the next idle point", () => {
    expect(
      decide({
        event: { ...ended, queued: true },
        ledger: base,
        surface: immediate,
        budget,
        drift: big,
      }),
    ).toEqual({ action: "wait", due: "refresh" });
  });

  test("due recycle, compactions and turn total, in that order", () => {
    let l = { ...base, used: { tokens: budget.turnTotal, compactions: 3 } };
    expect(
      decide({
        event: ended,
        ledger: l,
        surface: immediate,
        budget,
        drift: none,
      }),
    ).toEqual({
      action: "recycle",
      reason: "compactions",
      warm: true,
    });
    l = { ...l, used: { tokens: budget.turnTotal, compactions: 2 } };
    expect(
      decide({
        event: ended,
        ledger: l,
        surface: immediate,
        budget,
        drift: none,
      }),
    ).toEqual({
      action: "recycle",
      reason: "turn_total",
      warm: true,
    });
    l = markRecycle(l, "drift_overflow", at(4));
    expect(
      decide({
        event: ended,
        ledger: l,
        surface: immediate,
        budget,
        drift: none,
      }),
    ).toEqual({
      action: "recycle",
      reason: "drift_overflow",
      warm: true,
    });
    expect(markRecycle(l, "cold", at(9)).recycle?.reason).toBe(
      "drift_overflow",
    );
  });

  test("cold: only on a tick, idle long enough, with a large context", () => {
    const l = { ...base, lastTurnAt: at(0) };
    const tick = (minute: number) =>
      ({
        kind: "tick",
        at: new Date(Date.parse(at(0)) + minute * 60_000).toISOString(),
      }) as const;
    const big = { tokens: budget.window * 0.5 };
    const small = { tokens: budget.window * 0.2 };
    expect(
      decide({
        event: tick(61),
        ledger: l,
        surface: immediate,
        budget,
        drift: none,
        observed: big,
      }),
    ).toEqual({
      action: "recycle",
      reason: "cold",
      warm: false,
    });
    expect(
      decide({
        event: tick(59),
        ledger: l,
        surface: immediate,
        budget,
        drift: none,
        observed: big,
      }).action,
    ).toBe("none");
    expect(
      decide({
        event: tick(61),
        ledger: l,
        surface: immediate,
        budget,
        drift: none,
        observed: small,
      }).action,
    ).toBe("none");
    expect(
      decide({
        event: tick(61),
        ledger: l,
        surface: immediate,
        budget,
        drift: none,
      }).action,
    ).toBe("none");
  });
});
