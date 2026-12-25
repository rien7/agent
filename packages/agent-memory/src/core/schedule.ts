/**
 * Schedule: whether to run upkeep now, as a pure decision.
 *
 * The shell calls `decide` on events (a periodic tick, the agent going idle,
 * a session about to be recycled, an explicit request) and acts on the
 * answer. Two levels:
 *
 * - `hint`: when the agent goes idle and health has findings, nudge it with
 *   them. Repeats are suppressed for a cooldown unless new findings appear
 *   or the entry note grew by a set share since the last hint. Hint memory is
 *   not persisted: after a restart one hint may repeat, which is harmless.
 * - `job`: hints, plus a daily job at a local time. A day whose slot was
 *   missed (machine off) catches up later that day. The job waits for a
 *   quiet period after the last activity (editing notes mid-conversation
 *   would also invalidate the prompt cache), retries failures after a gap
 *   and stops for the day after a number of them.
 *
 * Pure: no IO, no clock.
 */

import type { Finding } from "./health.ts";
import { localTime, parseClock } from "./time.ts";
import type { Checkpoint, Trigger } from "./upkeep.ts";

export type ScheduleEvent =
  | { kind: "tick" }
  | { kind: "idle" }
  | { kind: "recycle" }
  | { kind: "manual" };

export interface Activity {
  /** Epoch ms of the last turn or owner message; null when never active. */
  lastActiveAt: number | null;
  /** A turn is in progress. */
  busy: boolean;
}

export interface LastHint {
  at: number;
  keys: readonly string[];
  /** Estimated tokens of the entry note when the hint went out. */
  entryTokens: number;
}

export interface SchedulePolicy {
  level: "hint" | "job";
  timeZone: string;
  /** Local "HH:MM" of the daily job. */
  dailyAt: string;
  quietMs: number;
  retryMs: number;
  maxFailuresPerDay: number;
  hintCooldownMs: number;
  /** Share the entry note must grow by to repeat a hint within the cooldown. */
  hintGrowth: number;
}

export const defaultSchedulePolicy: Omit<SchedulePolicy, "timeZone"> = {
  level: "hint",
  dailyAt: "03:00",
  quietMs: 30 * 60_000,
  retryMs: 15 * 60_000,
  maxFailuresPerDay: 3,
  hintCooldownMs: 24 * 60 * 60_000,
  hintGrowth: 0.25,
};

export type SkipReason =
  | "running"
  | "busy"
  | "healthy"
  | "cooldown"
  | "nothing_pending"
  | "level"
  | "before_slot"
  | "done_today"
  | "failing"
  | "retry_gap"
  | "not_quiet";

export type Decision = { run: Trigger } | { skip: SkipReason; retryAt?: Date };

export interface DecideInput {
  event: ScheduleEvent;
  now: Date;
  checkpoint: Checkpoint;
  activity: Activity;
  findings: readonly Finding[];
  lastHint: LastHint | null;
  /** Unabsorbed evidence or unchecked lines exist (what a job would work on). */
  pending: boolean;
  /** Estimated tokens of the entry note now. */
  entryTokens: number;
  policy: SchedulePolicy;
}

export function decide(input: DecideInput): Decision {
  const { event, now, checkpoint: cp, activity, policy } = input;
  const t = now.getTime();
  if (cp.running) return { skip: "running" };
  if (activity.busy) return { skip: "busy" };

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
      if (t - last.at >= policy.hintCooldownMs) return { run: "hint" };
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

    case "tick": {
      if (policy.level !== "job") return { skip: "level" };
      const local = localTime(now, policy.timeZone);
      const slot = parseClock(policy.dailyAt);
      if (local.minutes < slot)
        return {
          skip: "before_slot",
          retryAt: new Date(t + (slot - local.minutes) * 60_000),
        };
      const daily = cp.runs.daily;
      if (
        daily &&
        daily.outcome !== "failed" &&
        localTime(new Date(daily.at), policy.timeZone).day === local.day
      ) {
        return { skip: "done_today" };
      }
      if (
        cp.failures?.day === local.day &&
        cp.failures.count >= policy.maxFailuresPerDay
      )
        return { skip: "failing" };
      if (daily?.outcome === "failed") {
        const retryAt = Date.parse(daily.at) + policy.retryMs;
        if (t < retryAt)
          return { skip: "retry_gap", retryAt: new Date(retryAt) };
      }
      if (!input.pending && input.findings.length === 0)
        return { skip: "nothing_pending" };
      if (
        activity.lastActiveAt !== null &&
        t - activity.lastActiveAt < policy.quietMs
      ) {
        return {
          skip: "not_quiet",
          retryAt: new Date(activity.lastActiveAt + policy.quietMs),
        };
      }
      return { run: "daily" };
    }
  }
}
