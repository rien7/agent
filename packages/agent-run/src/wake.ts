/**
 * When to wake the agent, and for which streams: a pure function of the
 * inbox (`InboxItem`s), what this run remembers, and the time.
 *
 * - Each item is `person` (someone waits on the reader), `agent` (only other
 *   agents do), `auto` (something happened that the product wants handled
 *   now), `never` (it waits in the inbox for the next turn) or `parked` (as
 *   `never`, and not told during a turn either). Default: an unread entry
 *   waiting → person or agent by who wrote it, else never. What was read and
 *   still waits wakes nobody again. An entry may say how it wakes instead
 *   (`Entry.wake` in `@rien7/agent/inbox`): those that do not come first, so
 *   what a person or an agent waits with is never held for the rest; then
 *   `auto`, then `screen`; one that says `never` wakes nobody.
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
 * `forget` drops what the state no longer needs, so it does not grow with
 * every stream there ever was.
 * `weigh` is `decide` with what it held back, and by which of these rules.
 * `wakeCounts` has several runs share `autoPerHour` and `agentPerMinute`.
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

/**
 * Someone waits on the reader with something unread: `person`, unless only
 * other agents do (`agent`). Of entries that say how they wake, the first of
 * `auto` and `screen` there is. Nothing: `never`.
 */
export const defaultClassify = (item: InboxItem): WakeClass => {
  if (item.waitingUnread === 0) return "never";
  const as = item.waitingUnreadAs;
  const by = item.waitingUnreadPlainBy ?? item.waitingUnreadBy;
  const plain = as
    ? item.waitingUnread - as.auto - as.screen - as.never
    : item.waitingUnread;
  if (plain > 0) return plain > by.agent ? "person" : "agent";
  if (as && as.auto > 0) return "auto";
  if (as && as.screen > 0) return "screen";
  return "never";
};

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
  /** Parked because the runtime refused to take the turn as it would be opened (`refuse`): why, as the turn's end said. */
  refused?: string;
}

/** A stream's entries a screen let pass without the reader: told once, at its next turn. */
export interface Screened {
  from: number;
  to: number;
  count: number;
  /** When the screen last let some pass (ms): the oldest are forgotten first. */
  at?: number;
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
  /** Streams a screen woke for and said why (`ScreenVerdict`), not yet told: the newest last. */
  woken?: Record<string, string[]>;
}

export const emptyWakeState = (): WakeState => ({ autoWakes: [], streams: {} });

/**
 * The wakes of several runs, counted together: what is a ceiling on cost for
 * one is one for all of them. Each run's own are in its record still; here is
 * what the others need to know. In memory: a run says its own as it starts.
 */
export interface WakeCounts {
  /** A run's own wakes, in place of what was known of them. A host says those of a run that is not running, from its record. */
  used(run: string, wakes: Pick<WakeState, "autoWakes" | "agentWakes">): void;
  /** `state` as that run has it, with the wakes of all others among its own: for `decide`, not to be kept. */
  counted(run: string, state: WakeState): WakeState;
  /**
   * Hear that a run no longer has a wake that was known of it, given back or
   * too old to count: one that waits for that may go. Returns the unsubscribe.
   */
  onFreed(listener: (run: string) => void): () => void;
}

export function wakeCounts(): WakeCounts {
  const all = new Map<string, { auto: number[]; agent: number[] }>();
  const listeners = new Set<(run: string) => void>();
  return {
    used(run, { autoWakes, agentWakes = [] }) {
      const had = all.get(run);
      if (autoWakes.length + agentWakes.length === 0) all.delete(run);
      else all.set(run, { auto: [...autoWakes], agent: [...agentWakes] });
      if (had && (isGone(had.auto, autoWakes) || isGone(had.agent, agentWakes)))
        for (const l of [...listeners]) l(run);
    },
    onFreed(listener) {
      const l = (run: string) => listener(run);
      listeners.add(l);
      return () => void listeners.delete(l);
    },
    counted(run, state) {
      const others = [...all].filter(([id]) => id !== run).map(([, w]) => w);
      if (others.length === 0) return state;
      const together = (
        own: readonly number[],
        of: (w: { auto: number[]; agent: number[] }) => number[],
      ) => [...own, ...others.flatMap(of)].sort((a, b) => a - b);
      return {
        ...state,
        autoWakes: together(state.autoWakes, (w) => w.auto),
        agentWakes: together(state.agentWakes ?? [], (w) => w.agent),
      };
    },
  };
}

/** Whether one of `before` is not in `after`. How many there are does not say: one goes as another comes. */
const isGone = (before: readonly number[], after: readonly number[]) => {
  const left = [...after];
  return before.some((t) => {
    const i = left.indexOf(t);
    if (i >= 0) left.splice(i, 1);
    return i < 0;
  });
};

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

/**
 * The rule that keeps a stream's unread entries from waking the agent now:
 * `burst` (it may not be over), `quiet_hours`, `agent_rate`
 * (`agentPerMinute`), `auto_rate` (`autoPerHour`), `screen_window` (gathering
 * for the screen), `screen_later` (the screen said later), `screening` (the
 * screen has it now), `parked` (by `classify`), `loop_guard`, `refused`
 * (the runtime refused how its turn was to be opened: `why` says what).
 */
export type HeldBy =
  | "burst"
  | "quiet_hours"
  | "agent_rate"
  | "auto_rate"
  | "screen_window"
  | "screen_later"
  | "screening"
  | "parked"
  | "loop_guard"
  | "refused";

export interface Held {
  stream: string;
  by: HeldBy;
  /** When the rule lets go (ms), if time alone does it. */
  until?: number;
  /** For `refused`: what the runtime said. */
  why?: string;
}

const HOUR = 3_600_000;
const MINUTE = 60_000;

export function decide(
  items: readonly InboxItem[],
  state: WakeState,
  now: number,
  policy: WakePolicy,
): WakeDecision {
  const { held: _, ...decision } = weigh(items, state, now, policy);
  return decision;
}

/**
 * `decide`, and the streams with something unread it held back. What wakes
 * nobody by its class (`never`), or was read already, is not held.
 */
export function weigh(
  items: readonly InboxItem[],
  state: WakeState,
  now: number,
  policy: WakePolicy,
): WakeDecision & { held: Held[] } {
  const out: WakeDecision & { held: Held[] } = { park: [], held: [] };
  const later = (at: number) => {
    if (at > now && (out.nextAt === undefined || at < out.nextAt))
      out.nextAt = at;
  };
  const hold = (stream: string, by: HeldBy, until?: number, why?: string) => {
    out.held.push({
      stream,
      by,
      ...(until === undefined ? {} : { until }),
      ...(why === undefined ? {} : { why }),
    });
    if (until !== undefined) later(until);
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
    if (cls === "parked" && it.unread > 0) hold(it.stream, "parked");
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
      if (it.seq <= memo.parkedAt) {
        if (it.unread > 0)
          if (memo.refused === undefined) hold(it.stream, "loop_guard");
          else hold(it.stream, "refused", undefined, memo.refused);
        continue;
      }
      memo = undefined;
    }
    if (memo && memo.strikes >= policy.loopStrikes && memo.seen === it.seen) {
      out.park.push({ stream: it.stream, seq: it.seq });
      if (it.unread > 0) hold(it.stream, "loop_guard");
      continue;
    }
    if (cls === "screen") {
      // Nothing new to screen (a `done` stream keeps its item while read).
      if (it.unread === 0) continue;
      const s = state.screening?.[it.stream];
      if (!s) {
        screening.push(it.stream);
        hold(it.stream, "screen_window", now + policy.screenWindowMs);
        continue;
      }
      const window = s.since + policy.screenWindowMs;
      const at = Math.max(window, s.notBefore ?? 0);
      if (at > now)
        hold(it.stream, at > window ? "screen_later" : "screen_window", at);
      else if (quietEnd !== null) hold(it.stream, "quiet_hours", quietEnd);
      else if (recent.length >= policy.autoPerHour)
        hold(it.stream, "auto_rate", (recent[0] ?? now) + HOUR);
      else {
        hold(it.stream, "screening");
        screen.push(it.stream);
      }
      continue;
    }
    if (cls === "person" || cls === "agent") {
      const newest = Date.parse(it.latest?.at ?? it.newestAt ?? "") || now;
      const oldest = Date.parse(it.waitingUnreadSince ?? "") || newest;
      const readyAt = Math.min(
        newest + policy.quietMs,
        oldest + policy.maxWaitMs,
      );
      if (readyAt > now) hold(it.stream, "burst", readyAt);
      else if (cls === "person") person.push(it.stream);
      else if (quietEnd !== null) hold(it.stream, "quiet_hours", quietEnd);
      else if (byAgents.length >= policy.agentPerMinute)
        hold(it.stream, "agent_rate", (byAgents[0] ?? now) + MINUTE);
      else agent.push(it.stream);
    } else {
      if (quietEnd !== null) {
        hold(it.stream, "quiet_hours", quietEnd);
        continue;
      }
      if (recent.length >= policy.autoPerHour) {
        hold(it.stream, "auto_rate", (recent[0] ?? now) + HOUR);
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
 * a wake end its screening. `now` (ms) dates the skips, for `forget`.
 */
export function noteScreen(
  state: WakeState,
  verdicts: readonly (
    | { stream: string; verdict: "wake"; why?: string }
    | { stream: string; verdict: "skip"; from: number; to: number }
    | { stream: string; verdict: "later"; notBefore: number }
  )[],
  now?: number,
): WakeState {
  const screening = { ...state.screening };
  const screened = { ...state.screened };
  let woken = state.woken;
  for (const v of verdicts) {
    if (v.verdict === "wake" && v.why) {
      const was = woken?.[v.stream] ?? [];
      woken = {
        ...woken,
        [v.stream]: [...was.filter((x) => x !== v.why), v.why].slice(-MAX_WHY),
      };
    }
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
      const at = now ?? prev?.at;
      screened[v.stream] = {
        from: Math.min(prev?.from ?? v.from, v.from),
        to: Math.max(prev?.to ?? v.to, v.to),
        count: (prev?.count ?? 0) + (v.to - v.from + 1),
        ...(at === undefined ? {} : { at }),
      };
    }
  }
  return { ...state, screening, screened, ...(woken ? { woken } : {}) };
}

/** Of the reasons a screen gave for waking a stream, those told at its turn. */
const MAX_WHY = 5;

/** The state once a turn about `streams` began: their screened entries are told, and why a screen woke for them; their screening is over. */
export function tellScreened(
  state: WakeState,
  streams: readonly string[],
): WakeState {
  const screened = { ...state.screened };
  const screening = { ...state.screening };
  const woken = { ...state.woken };
  for (const s of streams) {
    delete screened[s];
    delete screening[s];
    delete woken[s];
  }
  return { ...state, screened, screening, ...(state.woken ? { woken } : {}) };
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
  for (const p of parked) {
    const { refused: _, ...was } = streams[p.stream] ?? { seen: 0, strikes: 0 };
    streams[p.stream] = { ...was, parkedAt: p.seq };
  }
  return { ...state, streams };
}

/**
 * The state after the runtime refused a turn for these streams (`why`):
 * each is parked at its newest seq, so it is not woken for again until
 * something new comes in it, and held as `refused`. One that is not in
 * `items` has nothing to park.
 */
export function refuse(
  state: WakeState,
  streams: readonly string[],
  items: readonly InboxItem[],
  why: string,
): WakeState {
  const parked = streams.flatMap((s) => {
    const it = items.find((i) => i.stream === s);
    return it ? [{ stream: s, seq: it.seq }] : [];
  });
  if (parked.length === 0) return state;
  const next = park(state, parked);
  for (const p of parked) {
    const memo = next.streams[p.stream];
    if (memo) next.streams[p.stream] = { ...memo, refused: why };
  }
  return next;
}

/**
 * The state without what the runtime refused before (`refuse`): a run that
 * starts may open its turns otherwise (another runtime, other settings), so
 * those streams are tried again, once each.
 */
export function unrefuse(state: WakeState): WakeState {
  const refused = Object.entries(state.streams).filter(
    ([, m]) => m.refused !== undefined,
  );
  if (refused.length === 0) return state;
  const streams = { ...state.streams };
  for (const [s, m] of refused) {
    const { parkedAt: _, refused: __, ...rest } = m;
    streams[s] = { ...rest, strikes: 0 };
  }
  return { ...state, streams };
}

/**
 * The state without what it no longer needs, given all `items` of the inbox;
 * the same object when there is nothing to drop.
 * - A stream the inbox does not list has nothing unread: its strikes and its
 *   parking go. One that is listed keeps them.
 * - A screening window goes with the last unread entry it was for.
 * - What a screen let pass is read, so its stream need not be listed: the
 *   `keepScreened` streams it did so for last are kept. The reader is not told
 *   of the others; their entries are in the record like any.
 */
export function forget(
  state: WakeState,
  items: readonly InboxItem[],
  keepScreened: number = runDefaults.run.keepScreened,
): WakeState {
  const listed = new Set(items.map((i) => i.stream));
  const unread = new Set(
    items.filter((i) => i.unread > 0).map((i) => i.stream),
  );
  const streams = only(state.streams, (s) => listed.has(s));
  const screening = only(state.screening, (s) => unread.has(s));
  // Why it was woken for goes with its turn, or with the stream.
  const woken = only(state.woken, (s) => listed.has(s));
  let screened = state.screened;
  const told = Object.entries(screened ?? {});
  if (told.length > keepScreened) {
    // Not by the order of the keys: a store need not keep it.
    told.sort(
      ([a, x], [b, y]) => (y.at ?? 0) - (x.at ?? 0) || (a < b ? -1 : 1),
    );
    screened = Object.fromEntries(told.slice(0, Math.max(0, keepScreened)));
  }
  if (
    streams === state.streams &&
    screening === state.screening &&
    screened === state.screened &&
    woken === state.woken
  )
    return state;
  return {
    ...state,
    streams,
    ...(screening ? { screening } : {}),
    ...(screened ? { screened } : {}),
    ...(woken ? { woken } : {}),
  };
}

/** `map` with the keys that pass; the same object when all do. */
function only<M extends Record<string, unknown> | undefined>(
  map: M,
  keep: (key: string) => boolean,
): M {
  const all = Object.entries(map ?? {});
  const kept = all.filter(([k]) => keep(k));
  return kept.length === all.length ? map : (Object.fromEntries(kept) as M);
}
