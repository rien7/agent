/**
 * Context budgets, derived from the model's context window so that a larger
 * window scales every limit. The shares are starting points; hosts should
 * calibrate them from measured `TurnRecord` sizes.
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

export const DEFAULT_WINDOW = contextDefaults.budget.window;

export function deriveContextBudget(
  window: number = DEFAULT_WINDOW,
  shares: Partial<ContextShares> = {},
): ContextBudget {
  if (!(window > 0)) throw new Error(`invalid window: ${window}`);
  const s = { ...defaultContextShares, ...shares };
  for (const [k, v] of Object.entries(s))
    if (!(v >= 0 && v <= 1)) throw new Error(`invalid share ${k}: ${v}`);
  if (s.stable + s.turnTotal > 1)
    throw new Error("stable + turnTotal exceed the window");
  const turnCap = Math.floor(window * s.turnCap);
  return {
    window,
    stable: Math.floor(window * s.stable),
    turnCap,
    turnTotal: Math.floor(window * s.turnTotal),
    drift: Math.floor(turnCap * s.drift),
  };
}
