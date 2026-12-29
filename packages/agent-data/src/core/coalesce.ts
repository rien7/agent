/**
 * Coalescing: when a subscription whose tags changed runs again.
 *
 * It runs once changes have been quiet for `quietMs`, and no later than
 * `maxWaitMs` after the first change it has not run for. So it runs at most
 * once per `quietMs` and at least once per `maxWaitMs` while changes keep
 * coming. The shell keeps the arrival times since the last run and asks
 * again at `at`, or when another change arrives.
 *
 * Pure: times are milliseconds, given.
 */

import { dataDefaults } from "../defaults.ts";

export interface CoalescePolicy {
  quietMs: number;
  maxWaitMs: number;
}

export const defaultCoalescePolicy: CoalescePolicy = dataDefaults.subscription;

export type CoalescePlan = { idle: true } | { run: true } | { at: number };

/** `arrivals`: when each change not yet run for arrived, in any order. */
export function plan(
  arrivals: readonly number[],
  now: number,
  policy: CoalescePolicy = defaultCoalescePolicy,
): CoalescePlan {
  if (arrivals.length === 0) return { idle: true };
  const first = Math.min(...arrivals);
  const last = Math.max(...arrivals);
  const at = Math.min(last + policy.quietMs, first + policy.maxWaitMs);
  return now >= at ? { run: true } : { at };
}
