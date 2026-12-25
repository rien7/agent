/**
 * Schedule: whether upkeep should run on an event, as a pure decision.
 *
 * The shell calls `decide` when the agent goes idle, a session is about to
 * be recycled, or upkeep is asked for, and acts on the answer:
 *
 * - `idle`: when health has findings, nudge the agent with them (`hint`).
 *   Repeats are suppressed for a cooldown unless new findings appear or the
 *   entry note grew by a set share since the last hint. Hint memory is not
 *   persisted: after a restart one hint may repeat, which is harmless.
 * - `recycle`: at `job` level, run the job before the session goes, when
 *   there is work pending.
 * - `manual`: always.
 *
 * Clock-driven runs (a nightly job, catching up a missed one, retrying a
 * failure) are the host's: its timer starts the job as idle-time work (in
 * `@rien7/agent-run`, `run.background`, which yields to a turn), and the
 * checkpoint says what already ran (`runs.daily`) and how often it failed
 * today (`failures`).
 *
 * Pure: no IO, no clock.
 */

import type { Finding } from "./health.ts";
import type { Checkpoint, Trigger } from "./upkeep.ts";

export type ScheduleEvent =
  | { kind: "idle" }
  | { kind: "recycle" }
  | { kind: "manual" };

export interface LastHint {
  at: number;
  keys: readonly string[];
  /** Estimated tokens of the entry note when the hint went out. */
  entryTokens: number;
}

export interface SchedulePolicy {
  level: "hint" | "job";
  hintCooldownMs: number;
  /** Share the entry note must grow by to repeat a hint within the cooldown. */
  hintGrowth: number;
}

export const defaultSchedulePolicy: SchedulePolicy = {
  level: "hint",
  hintCooldownMs: 24 * 60 * 60_000,
  hintGrowth: 0.25,
};

export type SkipReason =
  | "running"
  | "busy"
  | "healthy"
  | "cooldown"
  | "nothing_pending";

export type Decision = { run: Trigger } | { skip: SkipReason; retryAt?: Date };

export interface DecideInput {
  event: ScheduleEvent;
  now: Date;
  checkpoint: Checkpoint;
  /** A turn is in progress. */
  busy: boolean;
  findings: readonly Finding[];
  lastHint: LastHint | null;
  /** Unabsorbed evidence or unchecked lines exist (what a job would work on). */
  pending: boolean;
  /** Estimated tokens of the entry note now. */
  entryTokens: number;
  policy: SchedulePolicy;
}

export function decide(input: DecideInput): Decision {
  const { event, now, checkpoint: cp, policy } = input;
  if (cp.running) return { skip: "running" };
  if (input.busy) return { skip: "busy" };

  switch (event.kind) {
    case "manual":
      return { run: "manual" };

    case "recycle":
      return policy.level === "job" && input.pending
        ? { run: "before_recycle" }
        : { skip: "nothing_pending" };

    case "idle": {
      if (input.findings.length === 0) return { skip: "healthy" };
      const last = input.lastHint;
      if (!last) return { run: "hint" };
      const seen = new Set(last.keys);
      if (input.findings.some((f) => !seen.has(f.key))) return { run: "hint" };
      if (now.getTime() - last.at >= policy.hintCooldownMs)
        return { run: "hint" };
      if (
        last.entryTokens > 0 &&
        input.entryTokens >= last.entryTokens * (1 + policy.hintGrowth)
      )
        return { run: "hint" };
      return {
        skip: "cooldown",
        retryAt: new Date(last.at + policy.hintCooldownMs),
      };
    }
  }
}
