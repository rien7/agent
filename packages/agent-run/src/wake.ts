/**
 * When to wake the agent, and for which streams: a pure function of the
 * inbox (`InboxItem`s), what this run remembers, and the time.
 *
 * - Each item is `person` (someone waits on the reader), `auto` (something
 *   happened that the product wants handled now) or `never` (it waits in
 *   the inbox for the next turn). Default: waiting → person, else never.
 * - Person items wait for a burst to end: quiet for `quietMs` after the
 *   newest, at most `maxWaitMs` after the oldest waiting one. They are not
 *   capped and ignore quiet hours.
 * - Auto items honour quiet hours and at most `autoPerHour` wakes.
 * - Loop guard: a stream woken `loopStrikes` times while the reader's
 *   position there did not move is parked until something new arrives.
 * - At most `focus` streams per turn, person ones first, in inbox order.
 *
 * `noteWake` records a wake into the state; neither function mutates.
 */

import type { InboxItem } from "@rien7/agent-inbox";

export type WakeClass = "person" | "auto" | "never";

export interface WakePolicy {
  classify(item: InboxItem): WakeClass;
  quietMs: number;
  maxWaitMs: number;
  autoPerHour: number;
  /** When `now` (ms) is inside quiet hours, the end of them (ms); else null. */
  quietHours: (now: number) => number | null;
  loopStrikes: number;
  focus: number;
}

export const defaultWakePolicy: WakePolicy = {
  classify: (item) => (item.waiting > 0 ? "person" : "never"),
  quietMs: 2_000,
  maxWaitMs: 8_000,
  autoPerHour: 6,
  quietHours: () => null,
  loopStrikes: 3,
  focus: 3,
};

export interface StreamMemo {
  /** The reader's `seen` when the stream was last woken for. */
  seen: number;
  /** Wakes in a row with `seen` unchanged. */
  strikes: number;
  /** Parked at this seq: skipped until the stream grows past it. */
  parkedAt?: number;
}

export interface WakeState {
  /** Times (ms) of auto wakes in the last hour. */
  autoWakes: number[];
  streams: Record<string, StreamMemo>;
}

export const emptyWakeState = (): WakeState => ({ autoWakes: [], streams: {} });

export interface WakeDecision {
  wake?: { focus: string[]; reason: "person" | "auto" };
  /** When to decide again (ms), when something is pending. */
  nextAt?: number;
  /** Streams parked by this decision (record with `park`). */
  park: { stream: string; seq: number }[];
}

const HOUR = 3_600_000;

export function decide(
  items: readonly InboxItem[],
  state: WakeState,
  now: number,
  policy: WakePolicy,
): WakeDecision {
  const out: WakeDecision = { park: [] };
  const later = (at: number) => {
    if (at > now && (out.nextAt === undefined || at < out.nextAt))
      out.nextAt = at;
  };
  const person: string[] = [];
  const auto: string[] = [];
  const recent = state.autoWakes.filter((t) => t > now - HOUR);
  const quietEnd = policy.quietHours(now);
  for (const it of items) {
    const cls = policy.classify(it);
    if (cls === "never") continue;
    let memo = state.streams[it.stream];
    if (memo?.parkedAt !== undefined) {
      if (it.seq <= memo.parkedAt) continue;
      memo = undefined;
    }
    if (memo && memo.strikes >= policy.loopStrikes && memo.seen === it.seen) {
      out.park.push({ stream: it.stream, seq: it.seq });
      continue;
    }
    if (cls === "person") {
      const newest = Date.parse(it.latest?.at ?? it.newestAt ?? "") || now;
      const oldest = Date.parse(it.waitingSince ?? "") || newest;
      const readyAt = Math.min(
        newest + policy.quietMs,
        oldest + policy.maxWaitMs,
      );
      if (readyAt <= now) person.push(it.stream);
      else later(readyAt);
    } else {
      if (quietEnd !== null) {
        later(quietEnd);
        continue;
      }
      if (recent.length >= policy.autoPerHour) {
        later((recent[0] ?? now) + HOUR);
        continue;
      }
      auto.push(it.stream);
    }
  }
  const focus = [...person, ...auto].slice(0, policy.focus);
  if (focus.length > 0)
    out.wake = { focus, reason: person.length > 0 ? "person" : "auto" };
  return out;
}

/** The state after a wake for `focus` (`items` as decided on). */
export function noteWake(
  state: WakeState,
  wake: NonNullable<WakeDecision["wake"]>,
  items: readonly InboxItem[],
  now: number,
): WakeState {
  const streams = { ...state.streams };
  for (const s of wake.focus) {
    const seen = items.find((i) => i.stream === s)?.seen ?? 0;
    const prev = streams[s];
    streams[s] = {
      seen,
      strikes:
        prev && prev.parkedAt === undefined && prev.seen === seen
          ? prev.strikes + 1
          : 1,
    };
  }
  return {
    autoWakes: [
      ...state.autoWakes.filter((t) => t > now - HOUR),
      ...(wake.reason === "auto" ? [now] : []),
    ],
    streams,
  };
}

export function park(
  state: WakeState,
  parked: WakeDecision["park"],
): WakeState {
  if (parked.length === 0) return state;
  const streams = { ...state.streams };
  for (const p of parked)
    streams[p.stream] = {
      ...(streams[p.stream] ?? { seen: 0, strikes: 0 }),
      parkedAt: p.seq,
    };
  return { ...state, streams };
}
