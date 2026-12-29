/**
 * When to wake the agent, and for which streams: a pure function of the
 * inbox (`InboxItem`s), what this run remembers, and the time.
 *
 * - Each item is `person` (someone waits on the reader), `agent` (only other
 *   agents do), `auto` (something happened that the product wants handled
 *   now), `never` (it waits in the inbox for the next turn) or `parked` (as
 *   `never`, and not told during a turn either). Default: an unread entry
 *   waiting → person or agent by who wrote it, else never. What was read and
 *   still waits wakes nobody again.
 * - Person items wait for a burst to end: quiet for `quietMs` after the
 *   newest, at most `maxWaitMs` after the oldest unread one that waits. They are not
 *   capped and ignore quiet hours.
 * - Agent items gather a burst the same way. They honour quiet hours and at
 *   most `agentPerMinute` turns, and neither meet `autoPerHour` nor use it
 *   up. Replying to an agent is optional, so what keeps two agents from
 *   answering each other forever is a budget, not this (the kit's
 *   `agentPeers`, through `parked`; it sets `agentPerMinute` too).
 * - Auto items honour quiet hours and at most `autoPerHour` wakes.
 * - Loop guard: a stream woken `loopStrikes` times while the reader's
 *   position there did not move is parked until something new arrives.
 * - At most `focus` streams per turn: person ones first, then agents', then
 *   auto, each in inbox order.
 * - `screen` items are for a screen to decide (the run's `screen` option):
 *   gathered for `screenWindowMs` from when they were first seen, then
 *   handed over (`WakeDecision.screen`), unless a `later` holds them. Quiet
 *   hours and `autoPerHour` hold them too, as a screened-in wake is an auto
 *   wake.
 *
 * `noteWake` records a wake into the state; neither function mutates.
 */

import type { InboxItem } from "@rien7/agent-inbox";
import { runDefaults } from "./defaults.ts";

export type WakeClass =
  | "person"
  | "agent"
  | "auto"
  | "never"
  | "parked"
  | "screen";

export interface WakePolicy {
  classify(item: InboxItem): WakeClass;
  quietMs: number;
  maxWaitMs: number;
  autoPerHour: number;
  /** Most turns a minute driven by other agents' messages. */
  agentPerMinute: number;
  /** When `now` (ms) is inside quiet hours, the end of them (ms); else null. */
  quietHours: (now: number) => number | null;
  loopStrikes: number;
  focus: number;
  /** How long `screen` items gather before they are screened together. */
  screenWindowMs: number;
}

/** Someone waits on the reader with something unread: `person`, unless only other agents do (`agent`). Nobody: `never`. */
export const defaultClassify = (item: InboxItem): WakeClass =>
  item.waitingUnread === 0
    ? "never"
    : item.waitingUnread > item.waitingUnreadBy.agent
      ? "person"
      : "agent";

export const defaultWakePolicy: WakePolicy = {
  classify: defaultClassify,
  quietHours: () => null,
  ...runDefaults.wake,
};

export interface StreamMemo {
  /** The reader's `seen` when the stream was last woken for. */
  seen: number;
  /** Wakes in a row with `seen` unchanged. */
  strikes: number;
  /** Parked at this seq: skipped until the stream grows past it. */
  parkedAt?: number;
}

/** A stream's entries a screen let pass without the reader: told once, at its next turn. */
export interface Screened {
  from: number;
  to: number;
  count: number;
}

export interface WakeState {
  /** Times (ms) of auto wakes in the last hour. */
  autoWakes: number[];
  /** Times (ms) of wakes other agents' messages drove in the last minute. */
  agentWakes?: number[];
  streams: Record<string, StreamMemo>;
  /** Streams with entries waiting for the screen: since when (ms), and not before (`later`). */
  screening?: Record<string, { since: number; notBefore?: number }>;
  /** Streams with screened-out entries not yet told. */
  screened?: Record<string, Screened>;
}

export const emptyWakeState = (): WakeState => ({ autoWakes: [], streams: {} });

export interface WakeDecision {
  wake?: {
    focus: string[];
    /** `person` when any of them is; else `auto` when any is; else `agent`. */
    reason: "person" | "agent" | "auto";
    /** Agents' messages are among what drove it, and no person's: it counts for `agentPerMinute`. */
    agents?: true;
  };
  /** When to decide again (ms), when something is pending. */
  nextAt?: number;
  /** Streams parked by this decision (record with `park`). */
  park: { stream: string; seq: number }[];
  /** `screen` items whose window is over: screen them now. */
  screen?: string[];
  /** `screen` streams seen for the first time: their window starts now (record with `noteScreening`). */
  screening?: string[];
}

const HOUR = 3_600_000;
const MINUTE = 60_000;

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
  const agent: string[] = [];
  const auto: string[] = [];
  const screen: string[] = [];
  const screening: string[] = [];
  const recent = state.autoWakes.filter((t) => t > now - HOUR);
  const byAgents = (state.agentWakes ?? []).filter((t) => t > now - MINUTE);
  const quietEnd = policy.quietHours(now);
  for (const it of items) {
    const cls = policy.classify(it);
    if (cls === "never" || cls === "parked") continue;
    // It waits, but was read: a wait is not a new reason each time.
    if (
      (cls === "person" || cls === "agent") &&
      it.waiting > 0 &&
      it.unread === 0
    )
      continue;
    let memo = state.streams[it.stream];
    if (memo?.parkedAt !== undefined) {
      if (it.seq <= memo.parkedAt) continue;
      memo = undefined;
    }
    if (memo && memo.strikes >= policy.loopStrikes && memo.seen === it.seen) {
      out.park.push({ stream: it.stream, seq: it.seq });
      continue;
    }
    if (cls === "screen") {
      // Nothing new to screen (a `done` stream keeps its item while read).
      if (it.unread === 0) continue;
      const s = state.screening?.[it.stream];
      if (!s) {
        screening.push(it.stream);
        later(now + policy.screenWindowMs);
        continue;
      }
      const at = Math.max(s.since + policy.screenWindowMs, s.notBefore ?? 0);
      if (at > now) later(at);
      else if (quietEnd !== null) later(quietEnd);
      else if (recent.length >= policy.autoPerHour)
        later((recent[0] ?? now) + HOUR);
      else screen.push(it.stream);
      continue;
    }
    if (cls === "person" || cls === "agent") {
      const newest = Date.parse(it.latest?.at ?? it.newestAt ?? "") || now;
      const oldest = Date.parse(it.waitingUnreadSince ?? "") || newest;
      const readyAt = Math.min(
        newest + policy.quietMs,
        oldest + policy.maxWaitMs,
      );
      if (readyAt > now) later(readyAt);
      else if (cls === "person") person.push(it.stream);
      else if (quietEnd !== null) later(quietEnd);
      else if (byAgents.length >= policy.agentPerMinute)
        later((byAgents[0] ?? now) + MINUTE);
      else agent.push(it.stream);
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
  const focus = [...person, ...agent, ...auto].slice(0, policy.focus);
  if (focus.length > 0) {
    const agents = person.length === 0 && agent.length > 0;
    out.wake = {
      focus,
      reason:
        person.length > 0
          ? "person"
          : focus.some((s) => auto.includes(s))
            ? "auto"
            : "agent",
      ...(agents ? { agents: true as const } : {}),
    };
  } else if (screen.length > 0) out.screen = screen;
  if (screening.length > 0) out.screening = screening;
  return out;
}

/** The state with `streams`' screening windows started at `now`. */
export function noteScreening(
  state: WakeState,
  streams: readonly string[],
  now: number,
): WakeState {
  if (streams.length === 0) return state;
  const screening = { ...state.screening };
  for (const s of streams) screening[s] ??= { since: now };
  return { ...state, screening };
}

/**
 * The state after a screen's verdicts: `skip` adds `[from, to]` to what is
 * told later; `later` holds the stream until `notBefore`; both a skip and
 * a wake end its screening.
 */
export function noteScreen(
  state: WakeState,
  verdicts: readonly (
    | { stream: string; verdict: "wake" }
    | { stream: string; verdict: "skip"; from: number; to: number }
    | { stream: string; verdict: "later"; notBefore: number }
  )[],
): WakeState {
  const screening = { ...state.screening };
  const screened = { ...state.screened };
  for (const v of verdicts) {
    if (v.verdict === "later") {
      const s = screening[v.stream];
      screening[v.stream] = {
        since: s?.since ?? v.notBefore,
        notBefore: v.notBefore,
      };
      continue;
    }
    delete screening[v.stream];
    if (v.verdict === "skip" && v.to >= v.from) {
      const prev = screened[v.stream];
      screened[v.stream] = prev
        ? {
            from: Math.min(prev.from, v.from),
            to: Math.max(prev.to, v.to),
            count: prev.count + (v.to - v.from + 1),
          }
        : { from: v.from, to: v.to, count: v.to - v.from + 1 };
    }
  }
  return { ...state, screening, screened };
}

/** The state once a turn about `streams` began: their screened entries are told, their screening is over. */
export function tellScreened(
  state: WakeState,
  streams: readonly string[],
): WakeState {
  const screened = { ...state.screened };
  const screening = { ...state.screening };
  for (const s of streams) {
    delete screened[s];
    delete screening[s];
  }
  return { ...state, screened, screening };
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
    ...state,
    autoWakes: [
      ...state.autoWakes.filter((t) => t > now - HOUR),
      ...(wake.reason === "auto" ? [now] : []),
    ],
    agentWakes: [
      ...(state.agentWakes ?? []).filter((t) => t > now - MINUTE),
      ...(wake.agents ? [now] : []),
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
