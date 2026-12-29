import { describe, expect, test } from "bun:test";
import {
  type Decision,
  decide,
  deriveContextBudget,
  type Ledger,
  ledgerFromJson,
  ledgerToJson,
  markCompactAsked,
  markRecycle,
  markRecycleFailed,
  openLedger,
  recordCompaction,
} from "../src/core/index.ts";

const budget = deriveContextBudget(128_000);
const none = { changes: [], driftTokens: 0 };
const t0 = "2026-12-25T10:00:00.000Z";
const after = (ms: number) => new Date(Date.parse(t0) + ms).toISOString();
const base: Ledger = { ...openLedger("s", new Map()), lastTurnAt: t0 };
const idle = (ms: number) => ({ kind: "tick" as const, at: after(ms) });
const ended = { kind: "turn_end" as const, at: t0, queued: false };

describe("lifecycle additions", () => {
  test("a five-minute cache goes cold sooner; the recycle is cold", () => {
    const observed = { tokens: 70_000, cacheTtl: "5m" as const };
    const input = { ledger: base, surface: {}, budget, drift: none, observed };
    expect(decide({ ...input, event: idle(13 * 60_000) })).toEqual({
      action: "recycle",
      reason: "cold",
      warm: false,
    });
    expect(
      decide({
        ...input,
        event: idle(13 * 60_000),
        observed: { tokens: 70_000, cacheTtl: "1h" },
      }),
    ).toEqual({ action: "none" });
  });

  test("compaction: asked once per epoch, only where the host can, only on known usage", () => {
    const surface = { manualCompaction: true as const };
    const observed = { tokens: 80_000 };
    expect(
      decide({
        event: ended,
        ledger: base,
        surface,
        budget,
        drift: none,
        observed,
      }),
    ).toEqual({ action: "compact" });
    expect(
      decide({
        event: ended,
        ledger: base,
        surface: { compactionEvents: true },
        budget,
        drift: none,
        observed,
      }),
    ).toEqual({ action: "none" });
    expect(
      decide({ event: ended, ledger: base, surface, budget, drift: none }),
    ).toEqual({ action: "none" });
    const asked = markCompactAsked(base);
    expect(
      decide({
        event: ended,
        ledger: asked,
        surface,
        budget,
        drift: none,
        observed,
      }),
    ).toEqual({ action: "none" });
    expect(
      decide({
        event: ended,
        ledger: recordCompaction(asked),
        surface,
        budget,
        drift: none,
        observed,
      }),
    ).toEqual({ action: "compact" });
  });

  test("a runtime that cannot compact is recycled as its context nears the window", () => {
    const input = {
      event: ended,
      ledger: base,
      surface: {},
      budget,
      drift: none,
      observed: { tokens: 80_000 },
    };
    const recycle: Decision = {
      action: "recycle",
      reason: "window",
      warm: true,
    };
    expect(decide(input)).toEqual(recycle);
    expect(decide({ ...input, event: idle(60_000) })).toEqual(recycle);
    // Below the share, or on unknown usage, nothing.
    expect(decide({ ...input, observed: { tokens: 70_000 } })).toEqual({
      action: "none",
    });
    expect(decide({ ...input, observed: {} })).toEqual({ action: "none" });
    // The host's own limit in tokens counts here too.
    expect(
      decide({
        ...input,
        observed: { tokens: 20_000 },
        policy: { compactTokens: 20_000 },
      }),
    ).toEqual(recycle);
    expect(decide({ ...input, event: { ...ended, queued: true } })).toEqual({
      action: "wait",
      due: "window",
    });
    // One that failed holds it back.
    expect(decide({ ...input, ledger: markRecycleFailed(base, t0) })).toEqual({
      action: "none",
    });
    // A runtime seen to compact by itself is left to it.
    expect(decide({ ...input, ledger: recordCompaction(base) })).toEqual({
      action: "none",
    });
  });

  test("a failed recycle holds recycles back, except the host's own", () => {
    const failed = markRecycleFailed(markRecycle(base, "turn_total", t0), t0);
    const input = { ledger: failed, surface: {}, budget, drift: none };
    expect(decide({ ...input, event: idle(60_000) })).toEqual({
      action: "none",
    });
    expect(decide({ ...input, event: idle(7 * 60 * 60_000) })).toEqual({
      action: "recycle",
      reason: "turn_total",
      warm: true,
    });
    const own = markRecycleFailed(markRecycle(base, "switch", t0), t0);
    expect(decide({ ...input, ledger: own, event: idle(60_000) })).toEqual({
      action: "recycle",
      reason: "switch",
      warm: true,
    });
    // A refresh is not a recycle: it still happens.
    const big = { changes: [], driftTokens: budget.drift };
    expect(
      decide({
        event: idle(60_000),
        ledger: failed,
        surface: { opening: { mode: "append", refresh: "immediate" } },
        budget,
        drift: big,
      }),
    ).toEqual({ action: "refresh" });
  });

  test("older ledgers read back with the new fields", () => {
    const { compactAsked: _, recycleFailed: __, ...old } = ledgerToJson(base);
    const back = ledgerFromJson(old);
    expect(back.compactAsked).toBeNull();
    expect(back.recycleFailed).toBeNull();
  });
});
