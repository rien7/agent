/**
 * Context budgets, derived from the model's context window so that a larger
 * window scales every limit. The shares are starting points; hosts should
 * calibrate them from measured `TurnRecord` sizes. A host that knows its own
 * limits gives them in tokens instead (`ContextLimits`).
 *
 * Pure: no IO.
 */

import { contextDefaults } from "../defaults.ts";

export interface ContextShares {
  /** Opening (stable) context, of the window. */
  stable: number;
  /** One turn's turn + once blocks, of the window. */
  turnCap: number;
  /** All turn + once blocks of one session, of the window; when spent the session is recycled. */
  turnTotal: number;
  /** Accumulated stable drift that calls for a recycle, of `turnCap`: the delta must still fit a turn. */
  drift: number;
}

export const defaultContextShares: ContextShares = contextDefaults.shares;

export interface ContextBudget {
  window: number;
  stable: number;
  turnCap: number;
  turnTotal: number;
  drift: number;
}

/**
 * Limits in tokens, each in place of its share. `Infinity` is no limit: with
 * it on `stable` and `turnCap`, nothing is ever lowered or left out.
 */
export type ContextLimits = Partial<Omit<ContextBudget, "window">>;

export const DEFAULT_WINDOW = contextDefaults.budget.window;

export function deriveContextBudget(
  window: number = DEFAULT_WINDOW,
  shares: Partial<ContextShares> = {},
  limits: ContextLimits = {},
): ContextBudget {
  if (!(window > 0)) throw new Error(`invalid window: ${window}`);
  const s = { ...defaultContextShares, ...shares };
  for (const [k, v] of Object.entries(s))
    if (!(v >= 0 && v <= 1)) throw new Error(`invalid share ${k}: ${v}`);
  if (s.stable + s.turnTotal > 1)
    throw new Error("stable + turnTotal exceed the window");
  for (const [k, v] of Object.entries(limits))
    if (v !== undefined && !(v >= 0))
      throw new Error(`invalid limit ${k}: ${v}`);
  const turnCap = limits.turnCap ?? Math.floor(window * s.turnCap);
  return {
    window,
    stable: limits.stable ?? Math.floor(window * s.stable),
    turnCap,
    turnTotal: limits.turnTotal ?? Math.floor(window * s.turnTotal),
    // No cap on a turn: a delta always fits, so only a limit of its own recycles.
    drift: limits.drift ?? Math.floor(turnCap * s.drift),
  };
}
