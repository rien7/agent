import { describe, expect, test } from "bun:test";
import {
  budgetFor,
  compacted,
  contentHash,
  DEFAULT_WINDOW,
  driftRemedy,
  opened,
  planOpening,
  planTools,
  resumed,
  type Surface,
  windowOf,
} from "../src/core/index.ts";

const snap = (text: string) => new Map([["memory.entry", text]]);

describe("window and budget", () => {
  test("reported, else declared, else default", () => {
    expect(windowOf({})).toBe(DEFAULT_WINDOW);
    expect(windowOf({ window: 200_000 })).toBe(200_000);
    expect(windowOf({ window: 200_000 }, { window: 1_000_000 })).toBe(
      1_000_000,
    );
    expect(windowOf({ window: 200_000 }, { window: null })).toBe(200_000);
    expect(budgetFor({}, { window: 200_000 }).stable).toBe(20_000);
  });
});

describe("planOpening", () => {
  test("an option when the runtime takes one", () => {
    expect(planOpening({ opening: { mode: "append" } }, "S")).toEqual({
      kind: "option",
      mode: "append",
      text: "S",
    });
  });

  test("otherwise a once block for the first message, keyed by content", () => {
    const plan = planOpening({}, "S");
    expect(plan.kind).toBe("first_message");
    if (plan.kind !== "first_message") return;
    expect(plan.block).toMatchObject({
      id: "opening",
      delivery: "once",
      text: "S",
      key: `opening@${contentHash("S")}`,
    });
  });
});

describe("drift remedy", () => {
  test("refresh when immediate, at compaction when deferred, recycle when unknown or absent", () => {
    expect(
      driftRemedy({ opening: { mode: "append", refresh: "immediate" } }),
    ).toBe("refresh");
    expect(
      driftRemedy({ opening: { mode: "append", refresh: "next_compaction" } }),
    ).toBe("refresh_at_compaction");
    expect(driftRemedy({ opening: { mode: "replace" } })).toBe("recycle");
    expect(driftRemedy({})).toBe("recycle");
  });
});

describe("opening state", () => {
  const a = snap("- 住在杭州");
  const b = snap("- 住在上海");

  test("immediate: the supplied opening is active at once", () => {
    const s: Surface = { opening: { mode: "append", refresh: "immediate" } };
    expect(resumed(s, opened(a), b)).toEqual({ active: b, pending: null });
  });

  test("next compaction: pending until a compaction completes", () => {
    const s: Surface = {
      opening: { mode: "append", refresh: "next_compaction" },
    };
    const r = resumed(s, opened(a), b);
    expect(r).toEqual({ active: a, pending: b });
    expect(compacted(r)).toEqual({ active: b, pending: null });
    expect(resumed(s, r, new Map(a))).toEqual({ active: a, pending: null });
    expect(compacted(opened(a))).toEqual(opened(a));
  });

  test("untested refresh: resuming changes nothing", () => {
    expect(resumed({ opening: { mode: "replace" } }, opened(a), b)).toEqual(
      opened(a),
    );
  });
});

describe("planTools", () => {
  const cur = ["memory_read", "memory_write"];
  const want = ["memory_read", "context_search"];

  test("full: everything now", () => {
    expect(planTools({ toolChanges: "full" }, cur, want)).toEqual({
      now: { add: ["context_search"], remove: ["memory_write"] },
      later: { add: [], remove: [] },
    });
  });

  test("additions: adds now, removals wait", () => {
    expect(planTools({ toolChanges: "additions" }, cur, want)).toEqual({
      now: { add: ["context_search"], remove: [] },
      later: { add: [], remove: ["memory_write"] },
    });
  });

  test("none or unknown: everything waits", () => {
    for (const s of [{ toolChanges: "none" } as Surface, {}]) {
      expect(planTools(s, cur, want)).toEqual({
        now: { add: [], remove: [] },
        later: { add: ["context_search"], remove: ["memory_write"] },
      });
    }
  });
});
