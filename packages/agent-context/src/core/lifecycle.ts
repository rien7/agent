/**
 * Lifecycle: when a session should be compacted, refreshed (resumed with
 * the current opening) or recycled (a new session that opens from the same
 * sources). Decisions are only acted on at an idle point: a turn ended with
 * no input queued, or a tick while nothing runs.
 *
 * In order:
 * 1. A recycle, unless one failed within `retryMs` (then the session goes
 *    on; a host-requested `switch` or `restart` is never held back):
 *    marked earlier, too many compactions, the epoch's turn context spent,
 *    stable drift (a refresh where the runtime applies one at once), a cold
 *    session (idle past the cache's life with a large context), or a context
 *    past `compactShare` of the window in a runtime that cannot compact.
 * 2. A compaction, where the host can ask for one: the context is past
 *    `compactShare` of the window and none was asked for in this epoch.
 *
 * A runtime can compact when the host can ask it to, or when it reports
 * compactions of its own (declared, or seen in this session): that one is
 * left to do it itself.
 *
 * Nothing is decided on unknown facts: without a reported token count there
 * is no cold recycle, no window recycle and no compaction.
 *
 * A recycle is `warm` unless the session went cold: the agent was working
 * recently, so its own notes and todo list are still worth carrying over.
 *
 * Pure: no IO.
 */

import { contextDefaults } from "../defaults.ts";
import type { StableDelta } from "./blocks.ts";
import type { ContextBudget } from "./budget.ts";
import type { Ledger, RecycleReason } from "./ledger.ts";
import { driftRemedy, type Observed, type Surface } from "./surface.ts";

export interface LifecyclePolicy {
  /** Completed compactions after which the session is recycled. */
  compactions: number;
  /** Idle this long with a large context: the cache is gone, recycle instead of recomputing it. */
  coldIdleMs: number;
  /** The same, when the runtime reports a five-minute cache. */
  coldIdleShortCacheMs: number;
  /** "Large": context tokens at least this share of the window. */
  coldShare: number;
  /** "Large" in tokens, in place of `coldShare`. */
  coldTokens?: number;
  /** At an idle point past this share of the window, ask for a compaction, or recycle where the runtime cannot compact. */
  compactShare: number;
  /** The same in tokens, in place of `compactShare`. */
  compactTokens?: number;
  /** After a recycle failed, hold further recycles back this long. */
  retryMs: number;
}

export const defaultLifecyclePolicy: LifecyclePolicy = contextDefaults.policy;

export type LifecycleEvent =
  /** A turn ended; `queued` says input is waiting, so this is not an idle point. */
  | { kind: "turn_end"; at: string; queued: boolean }
  /** A periodic check while nothing runs. */
  | { kind: "tick"; at: string };

export type Due = "refresh" | "compact" | RecycleReason;

export type Decision =
  | { action: "none" }
  /** Resume with the current opening: clears stable drift, keeps the conversation. */
  | { action: "refresh" }
  /** Ask the runtime to compact now. */
  | { action: "compact" }
  | { action: "recycle"; reason: RecycleReason; warm: boolean }
  /** Something is due but input is queued: decide again at the next idle point. */
  | { action: "wait"; due: Due };

export interface DecideInput {
  event: LifecycleEvent;
  ledger: Ledger;
  surface: Surface;
  budget: ContextBudget;
  /** `stableDelta(ledger.opening.active, current stable)`. */
  drift: StableDelta;
  observed?: Observed;
  policy?: Partial<LifecyclePolicy>;
}

const HOST_REQUESTED: ReadonlySet<RecycleReason> = new Set([
  "switch",
  "restart",
]);

export function decide(input: DecideInput): Decision {
  const p = { ...defaultLifecyclePolicy, ...input.policy };
  const { ledger, event, budget } = input;
  const now = Date.parse(event.at);
  const tokens = input.observed?.tokens ?? null;
  const held =
    ledger.recycleFailed !== null &&
    now - Date.parse(ledger.recycleFailed) < p.retryMs;

  const due = ((): Due | null => {
    if (ledger.recycle && (!held || HOST_REQUESTED.has(ledger.recycle.reason)))
      return ledger.recycle.reason;
    if (!held) {
      if (ledger.used.compactions >= p.compactions) return "compactions";
      if (ledger.used.tokens >= budget.turnTotal) return "turn_total";
    }
    if (input.drift.driftTokens >= budget.drift) {
      if (driftRemedy(input.surface) === "refresh") return "refresh";
      if (!held) return "drift";
    }
    if (!held && event.kind === "tick" && ledger.lastTurnAt !== null) {
      const idle = now - Date.parse(ledger.lastTurnAt);
      const limit =
        input.observed?.cacheTtl === "5m"
          ? p.coldIdleShortCacheMs
          : p.coldIdleMs;
      if (
        idle >= limit &&
        tokens !== null &&
        tokens >= (p.coldTokens ?? p.coldShare * budget.window)
      )
        return "cold";
    }
    if (
      tokens !== null &&
      tokens >= (p.compactTokens ?? p.compactShare * budget.window)
    ) {
      if (input.surface.manualCompaction)
        return ledger.compactAsked === ledger.epoch ? null : "compact";
      const compactsItself =
        input.surface.compactionEvents || ledger.used.compactions > 0;
      if (!held && !compactsItself) return "window";
    }
    return null;
  })();

  if (due === null) return { action: "none" };
  if (event.kind === "turn_end" && event.queued) return { action: "wait", due };
  if (due === "refresh") return { action: "refresh" };
  if (due === "compact") return { action: "compact" };
  return { action: "recycle", reason: due, warm: due !== "cold" };
}
