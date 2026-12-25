/**
 * Lifecycle: when a session should be refreshed (resumed with the current
 * opening) or recycled (a brief, then a new session). Decisions are only
 * acted on at an idle point: a turn ended with no input queued, or a tick
 * while nothing runs. Then the brief is written in the background and input
 * that arrives meanwhile waits for the new session, so nobody waits on a
 * recycle unless they write during it.
 *
 * Pure: no IO.
 */

import type { StableDelta } from "./blocks.ts";
import type { ContextBudget } from "./budget.ts";
import type { Ledger, RecycleReason } from "./ledger.ts";
import { driftRemedy, type Observed, type Surface } from "./surface.ts";

export interface LifecyclePolicy {
  /** Completed compactions after which the session is recycled. */
  compactions: number;
  /** Idle this long with a large context: the cache is gone, recycle instead of recomputing it. */
  coldIdleMs: number;
  /** "Large": context tokens at least this share of the window. */
  coldShare: number;
}

export const defaultLifecyclePolicy: LifecyclePolicy = {
  compactions: 3,
  coldIdleMs: 60 * 60_000,
  coldShare: 0.5,
};

export type LifecycleEvent =
  /** A turn ended; `queued` says input is waiting, so this is not an idle point. */
  | { kind: "turn_end"; at: string; queued: boolean }
  /** A periodic check while nothing runs. */
  | { kind: "tick"; at: string };

export type Decision =
  | { action: "none" }
  /** Resume with the current opening: clears stable drift, keeps the conversation. */
  | { action: "refresh" }
  | { action: "recycle"; reason: RecycleReason }
  /** Something is due but input is queued: decide again at the next idle point. */
  | { action: "wait"; due: "refresh" | RecycleReason };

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

export function decide(input: DecideInput): Decision {
  const policy = { ...defaultLifecyclePolicy, ...input.policy };
  const { ledger, event } = input;
  const due = dueAction(input, policy);
  if (due === null) return { action: "none" };
  if (event.kind === "turn_end" && event.queued) return { action: "wait", due };
  return due === "refresh"
    ? { action: "refresh" }
    : { action: "recycle", reason: due };

  function dueAction(
    i: DecideInput,
    p: LifecyclePolicy,
  ): "refresh" | RecycleReason | null {
    if (ledger.recycle) return ledger.recycle.reason;
    if (ledger.used.compactions >= p.compactions) return "compactions";
    if (ledger.used.tokens >= i.budget.turnTotal) return "turn_total";
    if (i.drift.driftTokens >= i.budget.drift)
      return driftRemedy(i.surface) === "refresh" ? "refresh" : "drift";
    if (event.kind === "tick" && ledger.lastTurnAt !== null) {
      const idle = Date.parse(event.at) - Date.parse(ledger.lastTurnAt);
      const tokens = i.observed?.tokens ?? null;
      if (
        idle >= p.coldIdleMs &&
        tokens !== null &&
        tokens >= p.coldShare * i.budget.window
      )
        return "cold";
    }
    return null;
  }
}
