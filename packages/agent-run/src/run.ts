/**
 * The run: one agent's loop. It reads as one inbox reader, through one
 * context conversation, one runtime session at a time, one turn at a time.
 *
 * Everything that reaches the agent from outside is an inbox entry; there is
 * no side door. Its own unfinished work (a follow-up, a resend, background
 * work in the runtime) is the run's, kept in its store.
 *
 * 1. Wake: on new entries and on timers, `decide` (pure) says whether to
 *    start a turn and which streams it is about (its focus).
 * 2. Turn: the engine sends the turn (the inbox source puts the focused
 *    streams' new entries in its context); once the runtime took it, what
 *    the context showed is committed as seen and the turn is the tools'
 *    scope (`scope()`). A turn the runtime never took commits nothing.
 * 3. During the turn: new entries for the reader are told to it in one
 *    notice per burst (steered in), never their content.
 * 4. End: the engine's idle point, then the turn policies (an answer
 *    reminder, retries of transient failures), then the next wake.
 *
 * Also: `stop`, a watchdog for a turn that goes quiet (paused while the
 * runtime waits for an approval), recovery after a restart (a committed
 * turn is resent once with the same id, so the engine replays it
 * verbatim; what was to come next still comes), and background tasks that
 * run while idle and give way to the next turn.
 */

import {
  type Attachment,
  type Carried,
  hasAgents,
  type Inbox,
  type InboxItem,
  type InboxText,
  inboxText,
  type ReadSpan,
  type ViewEntry,
} from "@rien7/agent-inbox";
import { runDefaults } from "./defaults.ts";
import type { Driver, DriverEvent, Tokens } from "./driver.ts";
import {
  memoryRunStore,
  type NextTurn,
  type RunRecord,
  type RunStore,
  type TaskEnd,
  type Turn,
  type TurnReason,
} from "./store.ts";
import {
  defaultWakePolicy,
  emptyWakeState,
  forget,
  type Held,
  noteScreen,
  noteScreening,
  noteWake,
  park,
  refuse,
  tellScreened,
  unrefuse,
  type WakeCounts,
  type WakePolicy,
  type WakeState,
  weigh,
} from "./wake.ts";

/** A stream for the screen: its item and its unread entries (oldest first, at most 50). */
export interface ScreenItem {
  item: InboxItem;
  entries: ViewEntry[];
}

/**
 * `wake`: a turn for it; `{ wake, why }` too, and the turn is told why (a
 * line, in the reader's terms); `skip`: marked read for the reader, told at
 * its next turn; `later`: screen again after this long.
 */
export type ScreenVerdict =
  | "wake"
  | { wake: true; why: string }
  | "skip"
  | { laterMs: number };

/**
 * Decides, for `screen` items, whether they are worth a turn: one verdict
 * per item, in order. When `signal` aborts (the run's `screenTimeoutMs`),
 * return at once with what is decided: an item not decided yet can be
 * `later`. A screen that does not return within the run's `graceMs` after
 * the abort gets `screenOnError` for every item.
 */
export type Screen = (
  items: readonly ScreenItem[],
  signal: AbortSignal,
) => Promise<readonly ScreenVerdict[]>;

/** What the run needs from the context engine (`@rien7/agent/context`). */
/** An image for the runtime: a path on its machine. */
export interface RunImage {
  path: string;
  mediaType?: string;
}

export interface RunEngine {
  open?(conversation: string): Promise<unknown>;
  send(
    conversation: string,
    message: { id: string; text: string; images?: readonly RunImage[] },
  ): Promise<unknown>;
  idle?(
    conversation: string,
    event: { kind: "turn_end"; queued: boolean } | { kind: "tick" },
  ): Promise<unknown>;
  /**
   * Replace the session, whose context was too large for this message's turn,
   * with one that is told everything the turn did. Not `ok`: that would not
   * help or cannot be promised, and the session is as it was.
   */
  renew?(
    conversation: string,
    messageId: string,
  ): Promise<{ ok: true } | { ok: false; reason: string }>;
}

export type TurnOutcome =
  | "completed"
  | "aborted"
  | "failed"
  | "stalled"
  | "exited";

export interface TurnEnd {
  turn: Turn;
  outcome: TurnOutcome;
  failure?: string;
  reason?: string;
  /** Focused streams the reader posted a message in during the turn. */
  posted: string[];
  /** Every message the reader posted while the turn ran, in any stream, in order. */
  posts: { stream: string; seq: number }[];
  /** Focused streams where someone waited on the reader when the turn began and got neither a post nor done. Not those where only other agents did: replying to an agent is optional. */
  unanswered: string[];
  /** From the send to the end. */
  ms: number;
  /** From the send to the first thing the model put out: words, thinking or a tool call. Absent: nothing came, or the driver does not tell output apart. */
  firstOutputMs?: number;
  /** What the runtime reported using during the turn; absent: it reported nothing. */
  usage?: Tokens;
}

/** `a` + `b`; a part only one of them has is kept as it is. */
export function addUsage(a: Tokens, b: Tokens): Tokens {
  const out: Tokens = { input: a.input + b.input, output: a.output + b.output };
  for (const k of ["reasoning", "cacheRead", "cacheWrite", "cost"] as const)
    if (a[k] !== undefined || b[k] !== undefined)
      out[k] = (a[k] ?? 0) + (b[k] ?? 0);
  return out;
}

/** `total` less `base` (a running total's growth), never below 0. */
function growth(total: Tokens, base: Tokens | undefined): Tokens {
  if (!base) return { ...total };
  const out: Tokens = {
    input: Math.max(0, total.input - base.input),
    output: Math.max(0, total.output - base.output),
  };
  for (const k of ["reasoning", "cacheRead", "cacheWrite", "cost"] as const)
    if (total[k] !== undefined)
      out[k] = Math.max(0, (total[k] ?? 0) - (base[k] ?? 0));
  return out;
}

export interface FollowUp {
  /** Send the same turn again (same id: the engine replays it). */
  resend?: boolean;
  /**
   * With `resend`: in a new session that is told what the turn already did
   * (`RunEngine.renew`). When the engine refuses, the policies after this one
   * are asked, and without another answer the turn is not sent again.
   */
  renew?: boolean;
  /** A new turn's text (a follow-up). */
  note?: string;
  focus?: string[];
  delayMs?: number;
}

/** Decides what comes after a turn; the first policy that answers wins. */
export type TurnPolicy = (end: TurnEnd) => FollowUp | null | undefined;

/** Remind once when a turn ended without answering what waited on the reader (`unanswered`: other agents' messages alone are not reminded of). */
export function answerReminder(options: { text?: InboxText } = {}): TurnPolicy {
  const say = options.text ?? inboxText();
  return (end) => {
    if (end.outcome !== "completed" || end.turn.reason === "follow_up")
      return null;
    if (end.unanswered.length === 0) return null;
    return {
      note: say.reminder(end.unanswered),
      focus: end.unanswered,
    };
  };
}

/** Resend a turn that failed for a reason that passes (a rate limit, an overload, a crash). */
export function retryTransient(
  options: {
    failures?: readonly string[];
    backoffMs?: readonly number[];
    /** Most sends of one turn, the first included. Default: runDefaults.retryTransient.attempts. */
    attempts?: number;
  } = {},
): TurnPolicy {
  const failures: readonly string[] =
    options.failures ?? runDefaults.retryTransient.failures;
  const backoff: readonly number[] =
    options.backoffMs ?? runDefaults.retryTransient.backoffMs;
  const attempts = options.attempts ?? runDefaults.retryTransient.attempts;
  return (end) => {
    if (end.outcome !== "failed" && end.outcome !== "exited") return null;
    if (!end.failure || !failures.includes(end.failure)) return null;
    if (end.turn.attempt >= attempts) return null;
    return {
      resend: true,
      delayMs:
        backoff[Math.min(end.turn.attempt - 1, backoff.length - 1)] ?? 60_000,
    };
  };
}

/**
 * Send a turn that outgrew the context again, in a new session that is told
 * what the turn already did. Not one whose own input is too large, and not one
 * whose calls are not all known: those fail (`TurnEnd.reason` says why).
 */
export function resendOverflow(
  options: {
    failures?: readonly string[];
    /** Most times one turn goes on in a new session. Default: runDefaults.resendOverflow.times. */
    times?: number;
  } = {},
): TurnPolicy {
  const failures: readonly string[] =
    options.failures ?? runDefaults.resendOverflow.failures;
  const times = options.times ?? runDefaults.resendOverflow.times;
  return (end) =>
    end.outcome === "failed" &&
    end.failure !== undefined &&
    failures.includes(end.failure) &&
    (end.turn.renewed ?? 0) < times
      ? { resend: true, renew: true }
      : null;
}

export type RunEvent =
  /** A turn is being sent: the session opens, the context is packed. A send that fails ends it (`turn_ended`) without `turn_started`; a run closed before the send says nothing more of it. */
  | { kind: "turn_starting"; turn: Turn }
  /** The runtime took it. `stopping`: it was stopped before that, and stays so. */
  | { kind: "turn_started"; turn: Turn }
  /** It is being aborted: by `stop`, or by the watchdog (`stalled` came first). */
  | { kind: "turn_stopping"; turn: Turn }
  /** The runtime is done with it; the engine's idle point (a compaction, a new session) and what comes next are being settled. `turn_ended` follows. */
  | { kind: "turn_ending"; turn: Turn }
  /**
   * New entries during the turn, by stream. `read`: they were steered in as
   * they are (chat mode), and these are they; without it, the turn was only
   * told that there is more, if `steered`.
   */
  | {
      kind: "notice";
      turn: Turn;
      streams: string[];
      steered: boolean;
      read?: ReadSpan[];
    }
  /**
   * What was steered into `turn` (chat mode) never got to the model: these
   * entries are unread again, and wake a turn of their own. It can come after
   * the turn's end.
   */
  | { kind: "steer_dropped"; turn: Turn; read: ReadSpan[] }
  | { kind: "turn_ended"; end: TurnEnd; next: FollowUp | null }
  /**
   * The watchdog stops the turn: the runtime was not heard for `quietMs`
   * since `last`, what was heard then (`turn_started`: nothing since the
   * turn began). It does not count while the runtime waits for an answer,
   * so `approval_answered` means nothing came after the answer.
   */
  | {
      kind: "stalled";
      turn: Turn;
      quietMs: number;
      last: "turn_started" | DriverEvent["kind"];
    }
  | { kind: "parked"; streams: string[] }
  /** What holds unread entries back changed (`RunActivity.held`): all of it, as it is now. */
  | { kind: "held"; held: Held[] }
  /** The runtime's background work: `ended` owes the agent a turn about it (any turn that begins after it pays it). */
  | {
      kind: "task";
      state: "started" | "ended";
      taskId: string;
      /** `started`: what it is, as the runtime says; said again when it says more. */
      type?: string;
      title?: string;
      status?: TaskEnd["status"];
      summary?: string;
    }
  /** Someone cancelled it (`Run.cancel`, `by` whom and why): the runtime is asked to stop it, and `ended` follows once it has. When the runtime does not agree to, `error` says so and `started` is said again: it goes on. */
  | {
      kind: "task";
      state: "cancelled";
      taskId: string;
      by?: string;
      reason?: string;
    }
  /** Tokens used since the last report: in a turn, or between turns (`turn` null: a compaction, a background job). */
  /**
   * A session's usage grew: by `tokens`. `unattributed`: the part of it no
   * agent's own count covers (sub-agents the runtime does not attribute),
   * when the runtime says what the root's own part is.
   */
  | {
      kind: "usage";
      turn: Turn | null;
      tokens: Tokens;
      session?: string;
      unattributed?: Tokens;
    }
  /** What the run before left. `restored`: `turn` was to come next (a resend, a follow-up, a recovery) and still is. */
  | {
      kind: "recovered";
      turn: Turn;
      action: "resend" | "dropped" | "gave_up" | "restored";
    }
  | { kind: "approval"; turn: Turn | null; requestId: string; type: string }
  /** The runtime no longer waits for it: answered, withdrawn, or the turn it was asked in, or its process, ended. */
  | { kind: "approval_ended"; turn: Turn | null; requestId: string }
  /**
   * Idle work. `preempted`: a turn takes its place; `cancelled`: someone
   * cancelled it (`Run.cancel`, `by` whom and why). Either way it was told to
   * stop, and `ended` follows once it has.
   */
  | {
      kind: "background";
      name: string;
      state: "started" | "ended" | "preempted";
    }
  | {
      kind: "background";
      name: string;
      state: "cancelled";
      by?: string;
      reason?: string;
    }
  | {
      kind: "screened";
      results: {
        stream: string;
        verdict: "wake" | "skip" | "later";
        /** `wake`: why, as the screen said. */
        why?: string;
        /** `skip`: the entries marked read. */
        from?: number;
        to?: number;
        /** The screen failed, or timed out (then the items it had not decided are `later` or `screenOnError`). */
        error?: string;
      }[];
    }
  | { kind: "error"; error: string };

/** What a run is doing now: facts, as plain data. Times are epoch milliseconds. */
export interface RunActivity {
  /** The turn there is, until its `turn_ended`; `ending`: from `turn_ending` on. Null: none. */
  turn: (Omit<Turn, "state"> & { state: Turn["state"] | "ending" }) | null;
  /** A turn due by itself: a resend, a follow-up, or one owed to background work that ended. Entries that come before a resend or a follow-up wait behind it. */
  next: {
    /** Absent for an owed turn, which has none until it begins. */
    id?: string;
    reason: TurnReason;
    focus: string[];
    attempt: number;
    at: number;
  } | null;
  /**
   * When it decides again by itself (epoch ms): `next`, or the first `until`
   * of `held`. Not after now: it is deciding, something may have come in.
   * Absent: nothing is due, there is a turn, or it is paused. It has no event of its own.
   */
  due?: number;
  /** Streams with something unread that wake nobody now, and the rule that holds each, as last decided, by stream. Decided again when one of them is read. Empty during a turn: nothing is decided then. */
  held: Held[];
  /** The runtime's requests nobody answered yet. */
  approvals: {
    requestId: string;
    type: string;
    since: number;
    /** The turn it was asked in; absent: between turns. */
    turn?: string;
  }[];
  /** The runtime's background work; `cancellable` where the driver can stop one. */
  tasks: ({
    taskId: string;
    startedAt: number;
    type?: string;
    title?: string;
  } & Cancellable)[];
  /** Idle work (`Run.background`) running now. */
  background: ({ name: string; startedAt: number } & Cancellable) | null;
}

/** Whether work that is listed can be cancelled. Neither: it cannot. */
export interface Cancellable {
  /** `cancel` stops it. */
  cancellable?: true;
  /** It was told to stop, and has not yet. */
  stopping?: true;
}

/** Work of the run's to cancel, as `RunActivity` lists it, or only what names it: idle work (with `startedAt`, that one and no later one of its name), or the runtime's. */
export type RunWork = { name: string; startedAt?: number } | { taskId: string };

export interface CancelOptions {
  /** Who cancels it, a member's id: kept where the work's end is recorded. */
  by?: string;
  reason?: string;
}

/**
 * What a cancel came to. `cancelled`: by this one. `already_over`: it had
 * ended, or was told to stop before this; nothing changed. `not_found`: no
 * such work is listed, nor ended lately.
 */
export type CancelOutcome =
  | "cancelled"
  | "already_over"
  | "not_cancellable"
  | "not_found";

export interface RunOptions {
  /** The inbox reader the agent is. */
  reader: string;
  /** Its context conversation. */
  conversation: string;
  inbox: Inbox;
  engine: RunEngine;
  driver: Driver;
  /** The inbox context source: what it showed is committed once a turn starts; the spans it returns (an array of `ReadSpan`, as `inboxSource`'s) are the turn's `read`. */
  source?: { commit(conversation: string): Promise<unknown> };
  wake?: Partial<WakePolicy>;
  /**
   * Shared with other runs (`wakeCounts()`): `autoPerHour` and
   * `agentPerMinute` are then for all of them together. It is `conversation`
   * there.
   */
  counts?: WakeCounts;
  /** Default: an answer reminder, then retries of transient failures. */
  policies?: readonly TurnPolicy[];
  /**
   * Turn failures that say the runtime refused the turn as it would be
   * opened: sent again as it is, it is refused again. A turn that ends so,
   * with nothing to follow it, parks its streams (`refuse`) until something
   * new comes in them, held as `refused`; a run that starts tries them again.
   * Default: runDefaults.run.refusedFailures.
   */
  refusedFailures?: readonly string[];
  store?: RunStore;
  /** A turn's text; default: which streams it is about (the content is in its context). */
  text?: (turn: Turn) => string;
  /** What the run says about the inbox (turn text, notices, the default reminder): pass `inboxText(prefix)` when the tools have a prefix. */
  words?: InboxText;
  /**
   * Chat mode: the stream the agent is texted in. Its new messages are the
   * turn's own text (give the inbox source `inline: () => [chat]`), images
   * go with them, messages sent during a turn are steered in as they are,
   * the tools' default target is this stream, and bursts end sooner
   * (`quietMs` and `maxWaitMs` from runDefaults.chat unless `wake` says otherwise).
   */
  chat?: string;
  /** What goes with the chat's new messages, after them in the turn's text or the steered one. `turn`: as it is then (`starting`, or running when they are steered in). */
  carry?: (
    entries: readonly ViewEntry[],
    turn: Turn,
  ) => Promise<readonly Pick<Carried, "text">[]>;
  /** An attachment as an image for the runtime; null: not one. Default: an image media type whose uri is an absolute path. */
  image?: (
    attachment: Attachment,
    /** The entry it is attached to. */
    at: { stream: string; seq: number },
  ) => RunImage | null | Promise<RunImage | null>;
  /**
   * For items `wake.classify` calls `screen`: whether they are worth a
   * turn. Absent: such items never wake (as `never`). A skipped stream is
   * marked read for the reader up to what was screened, and its next turn
   * is told how many entries were let pass, with the last `screenContext`.
   */
  screen?: Screen;
  /** A screen taking longer fails. Default: runDefaults.run.screenTimeoutMs. */
  screenTimeoutMs?: number;
  /** The verdict when the screen fails or times out. Default: runDefaults.run.screenOnError (screened items are not addressed to the reader). */
  screenOnError?: "skip" | "wake";
  /** Screened-out entries shown at the next turn. Default: runDefaults.run.screenContext. */
  screenContext?: number;
  /** The runtime asks something during a turn: the host answers it (an approval card, say). */
  onApproval?: (
    request: { requestId: string; type: string },
    turn: Turn | null,
  ) => void;
  /** What a turn is told about background work that ended (or was lost to a restart). */
  runtimeText?: (ended: readonly TaskEnd[]) => string;
  /** A turn quiet this long is stopped as stalled. Default: runDefaults.run.watchdogMs. */
  watchdogMs?: number;
  /** New entries during a turn are told after this long, together. Default: runDefaults.run.noticeMs. */
  noticeMs?: number;
  /** How long an abort may take before the session is replaced. Default: runDefaults.run.graceMs. */
  graceMs?: number;
  /** An idle tick for the engine (cold recycles) this often; 0: none. Default: runDefaults.run.tickMs. */
  tickMs?: number;
  /** Sends of a committed turn after restarts before giving up. Default: runDefaults.run.recoverAttempts. */
  recoverAttempts?: number;
  now?: () => number;
  id?: () => string;
}

export interface RunScope {
  reader: string;
  stream?: string;
  turn: string;
  read?: readonly ReadSpan[];
}

/** `spans` with `more` added: one span per stream, from the lowest to the highest seq given. */
function addRead(
  spans: readonly ReadSpan[] | undefined,
  more: readonly ReadSpan[],
): ReadSpan[] {
  const out = (spans ?? []).map((x) => ({ ...x }));
  for (const m of more) {
    if (m.to < m.from) continue;
    const at = out.find((x) => x.stream === m.stream);
    if (at) {
      at.from = Math.min(at.from, m.from);
      at.to = Math.max(at.to, m.to);
    } else out.push({ stream: m.stream, from: m.from, to: m.to });
  }
  return out;
}

export interface Run {
  /** Rejects when its record cannot be read or stored: it is not started then, and can be again. Closed, it does nothing. */
  start(): Promise<void>;
  /** Stop the running turn. */
  stop(): Promise<void>;
  /**
   * Stop everything and detach. The record keeps the turn in flight and what
   * comes next, for the next start; `forget`: neither, what it did is over.
   */
  close(options?: { forget?: boolean }): Promise<void>;
  /** The tools' scope while a turn runs; null between turns. `read`: the entries the turn was given (`Turn.read`). */
  scope(): RunScope | null;
  /** The streams the current turn is about (for the inbox source's `focus`). */
  focus(): readonly string[];
  current(): Turn | null;
  /** What it is doing now. A listener that hears of a change finds it in here already. Closed: nothing. */
  activity(): RunActivity;
  /** Run `task` while idle; it is aborted (and given `graceMs`) when a turn is due. */
  background(name: string, task: (signal: AbortSignal) => Promise<void>): void;
  /** Cancel work `activity()` lists: idle work is aborted; the runtime is asked to stop its own, where the driver can. */
  cancel(work: RunWork, options?: CancelOptions): CancelOutcome;
  /** Decide again now (the host saw something the inbox did not report). */
  poke(): void;
  /**
   * True: begin no turn until it is said false. What runs goes on, and is
   * told of nothing new; what is due and what comes in waits, and a run
   * closed meanwhile has it at its next start. A turn the runtime begins by
   * itself is one all the same.
   */
  pause(paused: boolean): void;
  on(listener: (event: RunEvent) => void): () => void;
}

type Timer = ReturnType<typeof setTimeout>;

export const defaultRuntimeText = (ended: readonly TaskEnd[]): string => {
  const lines = ended.map(
    (e) =>
      `- ${e.taskId}: ${e.status === "lost" ? "lost: the runtime restarted while it ran, so its result is gone" : e.status}${e.summary ? `: ${e.summary}` : ""}`,
  );
  return `Background work you started has ended:\n${lines.join("\n")}\nIts results are with your runtime's own tools.`;
};

const defaultImage = (a: Attachment): RunImage | null =>
  a.mediaType?.startsWith("image/") && a.uri.startsWith("/")
    ? { path: a.uri, mediaType: a.mediaType }
    : null;

/** By code unit: the same in any locale. */
const order = (a: string, b: string) => (a < b ? -1 : a > b ? 1 : 0);

export function createRun(options: RunOptions): Run {
  const { reader, conversation, inbox, engine, driver } = options;
  const chat = options.chat;
  const base: WakePolicy = {
    ...defaultWakePolicy,
    ...(chat ? runDefaults.chat : {}),
    ...options.wake,
  };
  const screen = options.screen;
  // Without a screen, `screen` items never wake.
  const policy: WakePolicy = screen
    ? base
    : {
        ...base,
        classify: (i) => {
          const c = base.classify(i);
          return c === "screen" ? "never" : c;
        },
      };
  const toImage = options.image ?? defaultImage;
  const words = options.words ?? inboxText();
  /** A host's own words may leave this out. */
  const wokenLine = words.woken ?? inboxText().woken;
  const policies = options.policies ?? [
    answerReminder({ text: words }),
    retryTransient(),
    resendOverflow(),
  ];
  const store = options.store ?? memoryRunStore();
  const now = options.now ?? Date.now;
  let seq = 0;
  const newId =
    options.id ?? (() => `${conversation}:${Date.now().toString(36)}:${++seq}`);
  const watchdogMs = options.watchdogMs ?? runDefaults.run.watchdogMs;
  const noticeMs = options.noticeMs ?? runDefaults.run.noticeMs;
  const graceMs = options.graceMs ?? runDefaults.run.graceMs;
  const tickMs = options.tickMs ?? runDefaults.run.tickMs;
  const refusedFailures: readonly string[] =
    options.refusedFailures ?? runDefaults.run.refusedFailures;
  const recoverAttempts =
    options.recoverAttempts ?? runDefaults.run.recoverAttempts;
  const listeners = new Set<(e: RunEvent) => void>();

  let wake: WakeState = emptyWakeState();
  let turn: Turn | null = null;
  /** The turn whose end is being settled. */
  let ending: Turn | null = null;
  /** The turn of ours whose end is not in the record yet: the record keeps it until what follows is known. */
  let unsettled: Turn | null = null;
  /** The last turn that began: by the time another does, the turn before it. */
  let turnBefore: string | null = null;
  let follow: NextTurn | null = null;
  /** `follow` as the record has it: kept there until it is handed to the runtime. */
  let kept: NextTurn | null = null;
  /** Ends the runtime told of before `turn_started` was: settled after it, in order. */
  let early: DriverEvent[] = [];
  /** The turn the runtime has whose `turn_started` is not told yet; until it is, its state stays `starting`. */
  let taken: string | null = null;
  let stalled = false;
  let sentAt = 0;
  /** The runtime was given the turn: what the model puts out from here is the turn's. */
  let sent = false;
  let firstOutputMs: number | undefined;
  let used: Tokens | null = null;
  // Each session's last running total: what is new is the growth past it.
  const totals = new Map<string, Tokens>();
  let started = false;
  /** Its record is read: before that it does not know what it did, and decides nothing. */
  let loaded = false;
  let closed = false;
  let paused = false;
  /** The screen in flight; `close` aborts it. */
  let screening: AbortController | null = null;
  let pumping = false;
  /** When it decides again; the past while it does. */
  let due: number | undefined;
  let again = false;
  /** Requests that pause the watchdog in this turn. */
  const approvals = new Set<string>();
  /** Every request the runtime waits on, with a turn or without. */
  const asked = new Map<
    string,
    { type: string; since: number; turn?: string }
  >();
  let held: Held[] = [];
  /** What the watchdog last heard, and when. */
  let lastHeard: {
    last: "turn_started" | DriverEvent["kind"];
    at: number;
  } = { last: "turn_started", at: 0 };
  const posted = new Set<string>();
  let posts: TurnEnd["posts"] = [];
  const notices = new Set<string>();
  /** The turn that is being told of them, and how often in a row that failed. */
  let telling: Turn | null = null;
  let notTold = 0;
  /** The timer is for a try after a failure; a new entry had it come early already. */
  let retrying = false;
  let hurried = false;
  /** The chat's texts steered into this turn and the one before, by the id the driver was given. */
  const steers = new Map<
    string,
    {
      turn: Turn;
      read: ReadSpan;
      /** They were marked read. */
      seen: boolean;
      dropped: boolean;
      /** Taken by the runtime. */
      took: boolean;
      /** Not known yet whether it is taken and marked read. */
      busy: boolean;
      settle: () => void;
      /** Resolved once it is known whether the runtime took it. */
      settled: Promise<void>;
    }
  >();
  let steered = 0;
  /** Notices being steered in. `after`: the streams a later send of the turn is to be told of once it is known what became of this one. */
  const noticing = new Set<{ turn: string; after: Set<string> }>();
  /** What the turn was given before anything was steered in. */
  let given: readonly ReadSpan[] | undefined;
  /** Of that, what was steered into an earlier send of it. */
  let before: readonly ReadSpan[] | undefined;
  /** Dropped steers being made unread; a turn's end waits for it. */
  let undoing: Promise<void> = Promise.resolve();
  let atStart: { waiting: Set<string>; done: Map<string, number> } = {
    waiting: new Set(),
    done: new Map(),
  };
  const queue: { name: string; task: (s: AbortSignal) => Promise<void> }[] = [];
  let bg: {
    name: string;
    startedAt: number;
    ctrl: AbortController;
    done: Promise<void>;
  } | null = null;
  /** Work that ended lately, so a cancel that comes late is told so. */
  const over = new Set<string>();
  const ended = (key: string) => {
    over.delete(key);
    over.add(key);
    if (over.size > 64) over.delete(over.keys().next().value as string);
  };
  const timers: Record<
    "wake" | "watchdog" | "notice" | "grace" | "tick",
    Timer | null
  > = {
    wake: null,
    watchdog: null,
    notice: null,
    grace: null,
    tick: null,
  };
  const offs: (() => void)[] = [];

  const emit = (e: RunEvent) => {
    for (const l of [...listeners])
      try {
        l(e);
      } catch {
        // A listener does not change what happens.
      }
  };
  const report = (e: unknown) =>
    emit({ kind: "error", error: e instanceof Error ? e.message : String(e) });
  /** What a decision under way when the run closed would hold is not said: closed, nothing is. */
  const holding = (found: Held[]) => {
    if (closed) return;
    // The inbox lists by what is newest; that order is no change.
    const now = [...found].sort((a, b) => order(a.stream, b.stream));
    if (JSON.stringify(now) === JSON.stringify(held)) return;
    held = now;
    emit({ kind: "held", held: held.map((h) => ({ ...h })) });
  };
  /** The runtime waits no more for these requests. */
  const unasked = (t: Turn | null, ids: Iterable<string>) => {
    for (const requestId of [...ids])
      if (asked.delete(requestId))
        emit({
          kind: "approval_ended",
          turn: t ? { ...t } : null,
          requestId,
        });
  };
  const clear = (k: keyof typeof timers) => {
    const t = timers[k];
    if (t) clearTimeout(t);
    timers[k] = null;
  };
  const arm = (k: keyof typeof timers, ms: number, fn: () => void) => {
    clear(k);
    if (closed) return;
    timers[k] = setTimeout(
      () => {
        timers[k] = null;
        fn();
      },
      Math.max(0, ms),
    );
  };
  // The runtime's background work, and what ended since the last turn began.
  const tasks: NonNullable<RunRecord["tasks"]> = {};
  let owed: RunRecord["owed"];
  /** Those the runtime was asked to stop. */
  const stopping = new Set<string>();
  /** Closed for good: whatever is still being settled, no turn comes again. */
  let forgotten = false;
  /** The record is ahead of what is told: a restart must know that the runtime has it. */
  const asTaken = (t: Turn | null): Turn | null =>
    t && t.id === taken && t.state === "starting"
      ? { ...t, state: "active" }
      : t;
  const record = (): RunRecord => ({
    // One the runtime began meanwhile is dropped by a restart anyway.
    turn: forgotten ? null : asTaken(unsettled ?? turn),
    ...(kept && !forgotten ? { next: kept } : {}),
    wake,
    ...(Object.keys(tasks).length > 0 ? { tasks } : {}),
    ...(owed ? { owed } : {}),
  });
  const save = () => store.put(record());
  const runtimeText = options.runtimeText ?? defaultRuntimeText;

  function pump() {
    if (closed || !loaded) return;
    if (pumping) {
      again = true;
      return;
    }
    pumping = true;
    void (async () => {
      try {
        do {
          again = false;
          await step();
        } while (again && !closed);
      } catch (e) {
        due = undefined;
        report(e);
      } finally {
        pumping = false;
      }
    })();
  }

  const share = (state: WakeState) => options.counts?.used(conversation, state);
  async function step() {
    // A turn's end is settled first: what follows it goes before what came in.
    if (closed || paused || turn || ending || unsettled) return;
    try {
      await wakeOrWait();
    } finally {
      // What was set aside for a wake that did not come about is free again.
      share(wake);
    }
  }

  async function wakeOrWait() {
    clear("wake");
    const t = now();
    due = t;
    if (follow) {
      if (follow.at > t) {
        due = follow.at;
        arm("wake", follow.at - t, pump);
        return;
      }
      const f = follow;
      await preempt();
      if (paused) return;
      if (follow === f) follow = null;
      await begin(f.turn, []);
      return;
    }
    const items = await inbox.list(reader);
    if (paused) return;
    // Stored with the next save; until then a restart finds and drops it again.
    wake = forget(wake, items);
    const d = weigh(
      items,
      options.counts?.counted(conversation, wake) ?? wake,
      t,
      policy,
    );
    // Set aside before anything is awaited: another run may decide meanwhile.
    if (d.wake) share(noteWake(wake, d.wake, items, t));
    else if (d.screen?.length && screen)
      share(noteWake(wake, { focus: [], reason: "auto" }, items, t));
    else {
      const at = owed ? owed.since + policy.quietMs : undefined;
      due =
        at === undefined || (d.nextAt !== undefined && d.nextAt < at)
          ? d.nextAt
          : at;
    }
    // The turn it wakes is why the rest waits.
    if (!d.wake) holding(d.held);
    if (d.screening?.length) {
      wake = noteScreening(wake, d.screening, t);
      await save();
    }
    if (d.park.length > 0) {
      wake = park(wake, d.park);
      emit({ kind: "parked", streams: d.park.map((p) => p.stream) });
      await save();
    }
    if (!d.wake && owed) {
      const at = owed.since + policy.quietMs;
      if (at <= t) {
        await preempt();
        if (paused) return;
        await begin(
          {
            id: newId(),
            focus: [],
            reason: "runtime",
            attempt: 1,
            startedAt: t,
            state: "starting",
            note: runtimeText(owed.ended),
          },
          items,
        );
        return;
      }
      d.nextAt = d.nextAt === undefined ? at : Math.min(d.nextAt, at);
    }
    if (d.wake) {
      await preempt();
      // Closed meanwhile, it does not begin, and is not one that was.
      if (closed || paused) return;
      wake = noteWake(wake, d.wake, items, t);
      await begin(
        {
          id: newId(),
          focus: d.wake.focus,
          reason: d.wake.reason,
          attempt: 1,
          startedAt: t,
          state: "starting",
        },
        items,
      );
      return;
    }
    if (d.screen?.length && screen) {
      const woke = await screenNow(d.screen, items);
      if (woke) {
        await preempt();
        if (closed || paused) return;
        wake = noteWake(wake, { focus: woke, reason: "auto" }, items, now());
        await begin(
          {
            id: newId(),
            focus: woke,
            reason: "auto",
            attempt: 1,
            startedAt: now(),
            state: "starting",
          },
          items,
        );
        return;
      }
      again = true;
      return;
    }
    if (d.nextAt !== undefined) arm("wake", d.nextAt - t, pump);
    startBackground();
    if (tickMs > 0 && !timers.tick)
      arm("tick", tickMs, () => {
        if (!turn && engine.idle)
          void engine.idle(conversation, { kind: "tick" }).catch(report);
        pump();
      });
  }

  /** Screen `streams` now; the streams to wake for (at most `focus`), or null. */
  async function screenNow(
    streams: readonly string[],
    items: readonly InboxItem[],
  ): Promise<string[] | null> {
    const batch: ScreenItem[] = [];
    for (const s of streams) {
      const item = items.find((i) => i.stream === s);
      if (!item) continue;
      const entries = await inbox.history(s, { after: item.seen, limit: 50 });
      batch.push({ item, entries });
    }
    if (batch.length === 0 || closed || paused) return null;
    const ctrl = new AbortController();
    screening = ctrl;
    let timer: Timer | undefined;
    let verdicts: readonly ScreenVerdict[];
    let error: string | undefined;
    const after = (ms: number) =>
      new Promise<"late">((r) => {
        timer = setTimeout(() => r("late"), ms);
      });
    try {
      const work = (screen as Screen)(batch, ctrl.signal);
      let got = await Promise.race([
        work,
        after(options.screenTimeoutMs ?? runDefaults.run.screenTimeoutMs),
      ]);
      clearTimeout(timer);
      if (got === "late") {
        // Timed out: what it has decided by now still counts.
        error = "the screen timed out";
        ctrl.abort();
        got = await Promise.race([work, after(graceMs)]);
        if (got === "late") throw new Error(error);
      }
      if (got.length !== batch.length)
        throw new Error("the screen gave a verdict per item");
      verdicts = got;
    } catch (e) {
      ctrl.abort();
      error = e instanceof Error ? e.message : String(e);
      verdicts = batch.map(
        () => options.screenOnError ?? runDefaults.run.screenOnError,
      );
    } finally {
      if (timer) clearTimeout(timer);
      if (screening === ctrl) screening = null;
    }
    // Closed meanwhile: the verdicts are dropped, the items stay unseen.
    if (closed || paused) return null;
    const at = now();
    const notes: Parameters<typeof noteScreen>[1][number][] = [];
    const results: Extract<RunEvent, { kind: "screened" }>["results"] = [];
    const woke: string[] = [];
    for (const [i, b] of batch.entries()) {
      const v = verdicts[i] ?? "skip";
      const stream = b.item.stream;
      const extra = error === undefined ? {} : { error };
      if (v === "wake" || (typeof v === "object" && "wake" in v)) {
        const why =
          typeof v === "object" && v.why.trim() ? { why: v.why.trim() } : {};
        woke.push(stream);
        notes.push({ stream, verdict: "wake", ...why });
        results.push({ stream, verdict: "wake", ...why, ...extra });
      } else if (v === "skip") {
        const from = b.item.seen + 1;
        const to = b.item.seq;
        await inbox.seen(reader, stream, to).catch(report);
        notes.push({ stream, verdict: "skip", from, to });
        results.push({ stream, verdict: "skip", from, to, ...extra });
      } else {
        notes.push({
          stream,
          verdict: "later",
          notBefore: at + Math.max(0, v.laterMs),
        });
        results.push({ stream, verdict: "later", ...extra });
      }
    }
    wake = noteScreen(wake, notes, now());
    await save();
    emit({ kind: "screened", results });
    return woke.length > 0 ? woke.slice(0, policy.focus) : null;
  }

  /** What screens let pass in `focus`, told once; empty when nothing. */
  async function screenedNote(focus: readonly string[]): Promise<string> {
    const k = options.screenContext ?? runDefaults.run.screenContext;
    const parts: string[] = [];
    for (const s of focus) {
      const why = wake.woken?.[s];
      if (why?.length && wokenLine) parts.push(wokenLine(s, why));
      const sc = wake.screened?.[s];
      if (!sc) continue;
      const last =
        k > 0
          ? await inbox
              .history(s, { before: sc.to + 1, limit: k })
              .catch(() => [] as ViewEntry[])
          : [];
      parts.push(
        words.screened(
          s,
          sc,
          last.filter((e) => e.seq >= sc.from),
        ),
      );
    }
    wake = tellScreened(wake, focus);
    return parts.join("\n\n");
  }

  /**
   * Every turn of ours starts here: a wake, a follow-up, a resend, a
   * recovery. Nothing is sent once the run is closed.
   */
  async function begin(t: Turn, items: readonly InboxItem[]) {
    holding([]);
    // After what a listener did just now.
    if (closed) return;
    keepSteersOf(turnBefore);
    turn = { ...t, state: "starting" };
    turnBefore = t.id;
    given = t.read;
    before = t.steered;
    stalled = false;
    early = [];
    used = null;
    sent = false;
    firstOutputMs = undefined;
    posted.clear();
    posts = [];
    approvals.clear();
    emit({ kind: "turn_starting", turn: { ...turn } });
    const fresh =
      t.reason === "person" || t.reason === "agent" || t.reason === "auto";
    if (fresh) {
      const done = new Map<string, number>();
      for (const s of t.focus)
        done.set(s, (await inbox.cursor(reader, s)).done);
      atStart = {
        waiting: new Set(
          items
            .filter(
              (i) =>
                t.focus.includes(i.stream) && i.waiting > i.waitingBy.agent,
            )
            .map((i) => i.stream),
        ),
        done,
      };
    }
    await save();
    const id = turn.id;
    // Chat mode: the chat's new messages are the turn's text (a resend replays the record).
    let said: {
      text: string;
      images: RunImage[];
      from: number;
      through: number;
    } | null = null;
    if (chat && t.attempt === 1 && !t.note && t.focus.includes(chat))
      said = await heard(turn).catch((e) => {
        report(e);
        return null;
      });
    // What this turn's text tells, as it was (a resend tells nothing new).
    const untold = { wake, owed: t.attempt === 1 ? owed : undefined };
    const others = t.focus.filter((s) => s !== chat);
    const told = t.attempt === 1 ? await screenedNote(t.focus) : "";
    // Any turn that begins pays what is owed; one about it says so itself.
    const work =
      t.attempt === 1 && owed && t.reason !== "runtime"
        ? runtimeText(owed.ended)
        : "";
    if (t.attempt === 1) owed = undefined;
    const text =
      (t.note ??
        options.text?.(t) ??
        (said
          ? others.length > 0
            ? `${said.text}\n\n${words.turn(others)}`
            : said.text
          : words.turn(t.focus))) +
      (told ? `\n\n${told}` : "") +
      (work ? `\n\n${work}` : "");
    sentAt = now();
    try {
      if (!closed && engine.open) await engine.open(conversation);
      if (!closed) await driver.bind();
      const next = kept?.turn.id === id ? kept : null;
      if (next && !closed) {
        // From here the runtime may have it, so a restart must not send it
        // again. What its text tells is not told until the runtime took it.
        const put = () =>
          store.put({
            ...record(),
            wake: untold.wake,
            ...(untold.owed
              ? {
                  owed: {
                    since: untold.owed.since,
                    ended: [...untold.owed.ended, ...(owed?.ended ?? [])],
                  },
                }
              : {}),
          });
        kept = null;
        await put();
        if (closed && turn?.id === id) {
          // Not sent after all.
          kept = next;
          turn = null;
          await put();
        }
      }
      // Closed while it was starting: not sent, nothing committed. Its record
      // stays `starting`, which a restart drops, or with `next`, does.
      if (closed) {
        turn = null;
        return;
      }
      sent = true;
      await engine.send(conversation, {
        id,
        text,
        ...(said?.images.length ? { images: said.images } : {}),
      });
      await driver.bind();
      // Closed during the send: `close` aborted before the runtime had it.
      if (closed) await driver.abort().catch(report);
    } catch (e) {
      if (turn?.id === id)
        await finish({
          kind: "turn_ended",
          outcome: "failed",
          failure: failureOf(e) ?? "unknown",
          reason: e instanceof Error ? e.message : String(e),
        });
      return;
    }
    if (turn?.id !== id) return;
    // Stopped before the runtime had it: it stays that way.
    const stopped = turn.state === "stopping";
    taken = id;
    try {
      const committed = await options.source?.commit(conversation);
      const shown = Array.isArray(committed)
        ? (committed as ReadSpan[])
        : undefined;
      if (chat && said) await inbox.seen(reader, chat, said.through);
      const spans = [
        ...(shown ?? []),
        ...(chat && said
          ? [{ stream: chat, from: said.from, to: said.through }]
          : []),
      ];
      if (spans.length > 0 && turn?.id === id)
        turn.read = addRead(turn.read, spans);
      if (turn?.id === id) given = turn.read;
    } catch (e) {
      report(e);
    }
    await save().catch(report);
    taken = null;
    // Given up on meanwhile (it did not stop in time): its end is told already.
    if (turn?.id !== id) return;
    // In one step: whoever hears of anything finds the turn as it was last told.
    if (turn.state === "starting") turn.state = "active";
    emit({ kind: "turn_started", turn: { ...turn } });
    watch("turn_started");
    // Messages that came while the turn was starting are steered in like later ones.
    if (chat) notices.add(chat);
    if (notices.size > 0) tellSoon();
    // `halt` aborted before the runtime had it; closed, that was done above.
    if (stopped && !closed && turn?.id === id)
      void driver.abort().catch(report);
    const [end, ...more] = early;
    early = [];
    if (end) {
      const settled = finish(end);
      for (const e of more) onDriver(e);
      await settled;
    }
  }

  function watch(last: typeof lastHeard.last) {
    lastHeard = { last, at: now() };
    if (!turn || approvals.size > 0) {
      clear("watchdog");
      return;
    }
    arm("watchdog", watchdogMs, () => {
      if (!turn) return;
      stalled = true;
      emit({
        kind: "stalled",
        turn: { ...turn },
        quietMs: Math.max(0, now() - lastHeard.at),
        last: lastHeard.last,
      });
      void halt();
    });
  }

  /** A turn the runtime began itself, while idle: it is the run's turn like any other. */
  function adopt() {
    if (turn) return;
    holding([]);
    if (closed) return;
    const t = now();
    keepSteersOf(turnBefore);
    given = undefined;
    before = undefined;
    turn = {
      id: newId(),
      focus: [],
      reason: "runtime",
      attempt: 1,
      startedAt: t,
      state: "active",
      native: true,
    };
    turnBefore = turn.id;
    stalled = false;
    early = [];
    used = null;
    sentAt = t;
    sent = true;
    firstOutputMs = undefined;
    posted.clear();
    posts = [];
    approvals.clear();
    atStart = { waiting: new Set(), done: new Map() };
    // It pays what is owed: the runtime brought the work back itself.
    owed = undefined;
    clear("wake");
    // Idle work gives way; the session is the runtime's, so it is not replaced.
    if (bg) giveWay(bg);
    void save().catch(report);
    emit({ kind: "turn_started", turn: { ...turn } });
    watch("turn_started");
  }

  /** Abort the turn; replace the session when the abort does not end it in time. */
  async function halt() {
    const t = turn;
    if (!t) return;
    if (t.state !== "stopping") {
      t.state = "stopping";
      emit({ kind: "turn_stopping", turn: { ...t } });
    }
    try {
      await driver.abort();
    } catch (e) {
      report(e);
    }
    arm("grace", graceMs, () => {
      if (turn?.id !== t.id) return;
      void (async () => {
        try {
          await driver.close();
        } catch (e) {
          report(e);
        }
        loseTasks();
        await finish(
          {
            kind: "turn_ended",
            outcome: "aborted",
            reason: "did not stop in time",
          },
          true,
        );
      })();
    });
  }

  /** `gone`: the runtime's process was closed for it. */
  async function finish(e: DriverEvent, gone = false) {
    const t = turn;
    if (!t) return;
    turn = null;
    ending = t;
    if (!t.native) unsettled = t;
    try {
      await settle(t, e, gone || e.kind === "exited");
    } finally {
      if (ending === t) ending = null;
      if (unsettled === t) unsettled = null;
      // What came in meanwhile waited for this, also when it failed.
      pump();
    }
  }

  async function settle(t: Turn, e: DriverEvent, gone: boolean) {
    for (const k of ["watchdog", "notice", "grace"] as const) clear(k);
    notices.clear();
    telling = null;
    notTold = 0;
    retrying = false;
    hurried = false;
    if (gone) giveUpSteers();
    let outcome: TurnOutcome;
    let failure: string | undefined;
    let reason: string | undefined;
    if (e.kind === "exited") {
      outcome = "exited";
      failure = "runtime_exited";
      reason = e.reason;
    } else if (e.kind === "turn_ended") {
      outcome = stalled ? "stalled" : e.outcome;
      failure = e.failure;
      reason = e.reason;
    } else return;
    emit({ kind: "turn_ending", turn: { ...t } });
    // A steer that was lost is unread before what comes next is decided.
    await undoing;
    // What was asked between turns waits on, unless its process is gone.
    unasked(
      t,
      [...asked].flatMap(([id, a]) => (gone || a.turn === t.id ? [id] : [])),
    );
    const unanswered: string[] = [];
    for (const s of atStart.waiting) {
      if (!t.focus.includes(s) || posted.has(s)) continue;
      const done = (await inbox.cursor(reader, s).catch(() => null))?.done ?? 0;
      if (done > (atStart.done.get(s) ?? 0)) continue;
      unanswered.push(s);
    }
    const end: TurnEnd = {
      turn: t,
      outcome,
      ...(failure === undefined ? {} : { failure }),
      ...(reason === undefined ? {} : { reason }),
      posted: t.focus.filter((s) => posted.has(s)),
      posts,
      unanswered,
      ms: Math.max(0, now() - sentAt),
      ...(firstOutputMs === undefined ? {} : { firstOutputMs }),
      ...(used ? { usage: used } : {}),
    };
    if (outcome === "exited") await driver.close().catch(report);
    let next: FollowUp | null = null;
    for (const p of policies) {
      const f = p(end);
      if (!f) continue;
      if (f.resend && f.renew && !t.native) {
        const refused = await renew(t);
        if (refused !== null) {
          const not = `not sent again: ${refused}`;
          end.reason = end.reason ? `${end.reason} (${not})` : not;
          continue;
        }
      }
      next = f;
      break;
    }
    // A turn the runtime began has no text of ours to send again.
    if (next?.resend && t.native) next = null;
    // A session just opened for the turn to go on in has nothing to settle.
    if (engine.idle && !(next?.resend && next.renew))
      await engine
        .idle(conversation, { kind: "turn_end", queued: false })
        .catch(report);
    if (next) {
      const at = now() + (next.delayMs ?? 0);
      follow = next.resend
        ? { turn: { ...t, attempt: t.attempt + 1, state: "starting" }, at }
        : {
            turn: {
              id: newId(),
              focus: next.focus ?? t.focus,
              reason: "follow_up",
              attempt: 1,
              startedAt: at,
              state: "starting",
              ...(next.note === undefined ? {} : { note: next.note }),
              parent: t.id,
              ...(t.read ? { read: t.read } : {}),
            },
            at,
          };
    }
    // Opened so again, it is refused again: its streams wait for something new.
    if (!next && failure !== undefined && refusedFailures.includes(failure)) {
      const items = await inbox.list(reader).catch(() => null);
      if (items) {
        wake = refuse(wake, t.focus, items, reason ?? failure);
        emit({ kind: "parked", streams: [...t.focus] });
      }
    }
    // One save: the turn is over, and this is what comes next.
    kept = follow;
    if (unsettled === t) unsettled = null;
    await save();
    if (ending === t) ending = null;
    emit({ kind: "turn_ended", end, next });
  }

  /** Have the engine replace the session for the turn to go on in; why not, when it does not. */
  async function renew(t: Turn): Promise<string | null> {
    if (!engine.renew) return "the engine cannot move a turn to a new session";
    const before = t.renewed;
    // Counted first: a restart in the middle does not make room for another.
    t.renewed = (before ?? 0) + 1;
    try {
      await save();
      const r = await engine.renew(conversation, t.id);
      if (r.ok) {
        await unsteer(t).catch(report);
        return null;
      }
      if (before === undefined) delete t.renewed;
      else t.renewed = before;
      return r.reason;
    } catch (e) {
      // It may have been replaced all the same, so it stays counted.
      report(e);
      return e instanceof Error ? e.message : String(e);
    }
  }

  /** What was steered into the turn is not in its text: unread again, it is steered into the resend. */
  async function unsteer(t: Turn) {
    // The session they were for is gone.
    giveUpSteers();
    const gone = [...(t.steered ?? [])];
    for (const [id, s] of steers) {
      if (s.turn.id !== t.id) continue;
      await s.settled;
      steers.delete(id);
      // Marked read after the turn had ended.
      if (s.seen) gone.push(s.read);
    }
    delete t.steered;
    for (const s of gone) {
      await inbox.unseen(reader, s.stream, s.from);
      t.read = (t.read ?? []).flatMap((r) =>
        r.stream !== s.stream || r.to < s.from
          ? [r]
          : r.from < s.from
            ? [{ ...r, to: s.from - 1 }]
            : [],
      );
    }
    if (!t.read?.length) delete t.read;
  }

  /** The chat's unread messages as text and images, not yet marked read. */
  async function heard(t: Turn) {
    if (!chat) return null;
    const page = await inbox.read(reader, chat, {
      peek: true,
      limit: 50,
      maxChars: 16_000,
    });
    const entries = page.entries.filter(
      (e: ViewEntry) => e.author.id !== reader,
    );
    if (entries.length === 0) return null;
    const images: RunImage[] = [];
    for (const e of entries)
      for (const a of e.attachments ?? []) {
        const img = await toImage(a, { stream: chat, seq: e.seq });
        if (img) images.push(img);
      }
    const more = (await options.carry?.(entries, { ...t })) ?? [];
    return {
      text: [
        words.chat(entries),
        ...(hasAgents(entries, reader) && words.fromAgents()
          ? [words.fromAgents()]
          : []),
        ...more.map((c) => c.text),
        ...(words.answer() ? [words.answer()] : []),
      ].join("\n\n"),
      images,
      from: (entries[0] as ViewEntry).seq,
      through: page.through,
    };
  }

  /** Tell the turn of what is new, with what comes in the next moment. */
  function tellSoon() {
    // While it waits after a failure, one new entry may have it tried early: the inbox may be well again.
    if (timers.notice) {
      if (!retrying || hurried) return;
      hurried = true;
    }
    retrying = false;
    arm("notice", noticeMs, () => void notify().catch(report));
  }

  /** It could not be told: again later, later each time, whatever was to come sooner. */
  function tellLater() {
    retrying = true;
    arm("notice", noticeMs * 2 ** Math.min(notTold, 5), () => {
      retrying = false;
      hurried = false;
      void notify().catch(report);
    });
  }

  /** One at a time in a turn: what is being steered in is not marked read yet, and would be steered in again. */
  async function notify() {
    const t = turn;
    if (!t || paused || t.state !== "active" || telling === t) return;
    telling = t;
    let failed = true;
    try {
      await tellNew(t);
      failed = false;
    } finally {
      // Over, or sent again meanwhile: that one tells for itself.
      if (turn === t) {
        telling = null;
        notTold = failed ? notTold + 1 : 0;
        if (!failed) hurried = false;
        if (notices.size > 0) {
          if (failed) tellLater();
          else tellSoon();
        }
      }
    }
  }

  async function tellNew(t: Turn) {
    const all = await inbox.list(reader);
    if (turn !== t) return;
    // Parked streams wait for a later turn; they are not told in this one.
    const parked = new Set(
      all.filter((i) => policy.classify(i) === "parked").map((i) => i.stream),
    );
    const streams = [...notices].filter((s) => !parked.has(s));
    notices.clear();
    /** They could not be read, so nobody was told of them. */
    const back = (e: unknown) => {
      if (turn === t) for (const s of streams) notices.add(s);
      throw e;
    };
    if (chat && streams.includes(chat)) {
      // An earlier send of this turn is still steering texts in: the runtime may take them yet. It says when it is over.
      const waits = [...steers.values()].some(
        (s) => s.busy && s.turn.id === t.id,
      );
      const said = waits ? null : await heard(t).catch(back);
      if (turn !== t) return;
      streams.splice(streams.indexOf(chat), 1);
      if (said) {
        const read = [{ stream: chat, from: said.from, to: said.through }];
        const steered = await steerIn(t, said, {
          stream: chat,
          from: said.from,
          to: said.through,
        });
        emit({
          kind: "notice",
          turn: { ...t },
          streams: [chat],
          steered,
          ...(steered ? { read } : {}),
        });
      }
    }
    if (streams.length === 0 || turn !== t) return;
    // As with the texts: the runtime may yet take the one an earlier send of this turn is steering in.
    const earlier = [...noticing].find((n) => n.turn === t.id);
    if (earlier) {
      for (const s of streams) earlier.after.add(s);
      return;
    }
    const items = (await inbox.list(reader).catch(back)).filter(
      (i) => streams.includes(i.stream) && i.untold > 0,
    );
    if (items.length === 0 || turn !== t) return;
    const lines = items.map(
      (i) =>
        `${i.ref}: ${i.untold} new${i.waitingUnread > 0 ? `, ${i.waitingUnread} waiting on you` : ""}${i.title ? ` (${i.title})` : ""}`,
    );
    const mine = { turn: t.id, after: new Set(items.map((i) => i.stream)) };
    noticing.add(mine);
    let steered = false;
    try {
      steered = await driver.steer(words.notice(lines)).catch(() => false);
      // The runtime it was for is gone (`giveUpSteers`): nobody was told.
      if (!noticing.has(mine)) return;
      // Told, whatever became of the turn meanwhile.
      if (steered)
        for (const i of items) await inbox.tell(reader, i.stream, i.seq);
    } finally {
      // Sent again meanwhile, the turn waited for this.
      if (noticing.delete(mine) && turn && turn !== t && turn.id === t.id) {
        for (const s of mine.after) notices.add(s);
        tellSoon();
      }
    }
    if (turn !== t) return;
    emit({
      kind: "notice",
      turn: { ...t },
      streams: items.map((i) => i.stream),
      steered,
    });
  }

  /** Steer the chat's texts in and mark them read; false when the runtime did not take them. */
  async function steerIn(
    t: Turn,
    said: { text: string; images: RunImage[] },
    read: ReadSpan,
  ): Promise<boolean> {
    const id = `steer-${++steered}`;
    let settle = () => {};
    const s = {
      turn: t,
      read,
      seen: false,
      dropped: false,
      took: false,
      busy: true,
      settle: () => settle(),
      settled: new Promise<void>((r) => {
        settle = r;
      }),
    };
    steers.set(id, s);
    try {
      const took = await driver
        .steer(said.text, said.images, id)
        .catch(() => false);
      if (!took || s.dropped) {
        steers.delete(id);
        return false;
      }
      s.took = true;
      await inbox.seen(reader, read.stream, read.to);
      s.seen = true;
      // Sent again to the same session meanwhile, the turn has it all the same.
      if (turn?.id === t.id) {
        s.turn = turn;
        turn.read = addRead(turn.read, [read]);
        turn.steered = addRead(turn.steered, [read]);
        // Marked read, so a restart has to know whose it is.
        await save().catch(report);
      }
      return true;
    } finally {
      s.busy = false;
      settle();
      // Sent again meanwhile, the turn waited for this.
      if (turn && turn !== t && turn.id === t.id) {
        notices.add(read.stream);
        tellSoon();
      }
    }
  }

  /** The runtime they were for is gone, so it takes none it has not taken: they may be steered into the next, and a late answer counts for nothing. */
  function giveUpSteers() {
    noticing.clear();
    for (const s of steers.values())
      if (s.busy && !s.took) {
        s.dropped = true;
        s.busy = false;
        s.settle();
      }
  }

  /** A turn begins: a steer can still be reported lost for the one before it, not for older ones. */
  function keepSteersOf(id: string | null) {
    for (const [k, s] of steers) if (s.turn.id !== id) steers.delete(k);
  }

  /** The model never got a steer the runtime took: its entries are unread again. */
  function lost(id: string) {
    const s = steers.get(id);
    if (!s || s.dropped) return;
    s.dropped = true;
    undoing = undoing
      .then(async () => {
        await s.settled;
        steers.delete(id);
        if (!s.seen) return;
        await inbox.unseen(reader, s.read.stream, s.read.from);
        const t = s.turn;
        if (turn === t || ending === t) {
          let read = given?.length ? addRead(given, []) : undefined;
          let kept = before?.length ? addRead(before, []) : undefined;
          for (const o of steers.values())
            if (o.turn === t && o.seen && !o.dropped) {
              read = addRead(read, [o.read]);
              kept = addRead(kept, [o.read]);
            }
          if (read) t.read = read;
          else delete t.read;
          if (kept) t.steered = kept;
          else delete t.steered;
        }
        emit({
          kind: "steer_dropped",
          turn: { ...t },
          read: [{ ...s.read }],
        });
        if (!turn) pump();
      })
      .catch(report);
  }

  function startBackground() {
    if (bg || turn || closed || paused) return;
    const next = queue.shift();
    if (!next) return;
    const ctrl = new AbortController();
    const job = {
      name: next.name,
      startedAt: now(),
      ctrl,
      done: Promise.resolve(),
    };
    bg = job;
    emit({ kind: "background", name: next.name, state: "started" });
    // One cancelled as it was told of never begins.
    job.done = (async () => {
      if (!ctrl.signal.aborted) await next.task(ctrl.signal);
    })()
      .catch(report)
      .finally(() => {
        if (bg === job) bg = null;
        ended(`idle:${next.name}`);
        emit({ kind: "background", name: next.name, state: "ended" });
        pump();
      });
  }

  /** Idle work stops for a turn. Told to stop before (cancelled, say), it is not told again. */
  function giveWay(job: NonNullable<typeof bg>) {
    if (job.ctrl.signal.aborted) return;
    job.ctrl.abort();
    emit({ kind: "background", name: job.name, state: "preempted" });
  }

  async function preempt() {
    const job = bg;
    if (!job) return;
    giveWay(job);
    let timer: Timer | undefined;
    const late = await Promise.race([
      job.done.then(() => false),
      new Promise<boolean>((r) => {
        timer = setTimeout(() => r(true), graceMs);
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (late) {
      await driver.close().catch(report);
      unasked(null, asked.keys());
      loseTasks();
    }
    if (bg === job) bg = null;
    ended(`idle:${job.name}`);
  }

  /** Background work ended: a turn is owed for it. */
  function endTask(end: TaskEnd) {
    delete tasks[end.taskId];
    stopping.delete(end.taskId);
    ended(`task:${end.taskId}`);
    owed = {
      since: owed?.since ?? now(),
      ended: [...(owed?.ended ?? []), end],
    };
    emit({ kind: "task", state: "ended", ...end });
    void save().catch(report);
    if (!turn) pump();
  }

  /** The runtime's process or session is gone, and its background work with it. */
  function loseTasks() {
    for (const taskId of Object.keys(tasks))
      endTask({ taskId, status: "lost" });
  }

  function stopTask(taskId: string, how: CancelOptions) {
    stopping.add(taskId);
    emit({
      kind: "task",
      state: "cancelled",
      taskId,
      ...(how.by === undefined ? {} : { by: how.by }),
      ...(how.reason === undefined ? {} : { reason: how.reason }),
    });
    void (async () => {
      let why = "it did not agree to";
      try {
        if (await driver.stopTask?.(taskId)) return;
      } catch (e) {
        why = e instanceof Error ? e.message : String(e);
      }
      const task = tasks[taskId];
      if (closed || !task || !stopping.delete(taskId)) return;
      report(`the runtime did not stop ${taskId}: ${why}`);
      const { startedAt: _, ...what } = task;
      emit({ kind: "task", state: "started", taskId, ...what });
    })();
  }

  function onDriver(e: DriverEvent) {
    if (closed) return;
    switch (e.kind) {
      case "activity":
      case "model":
      case "subagent":
        // A session bound before the send says again what it did before.
        if (e.kind === "activity" && e.output && turn && sent)
          firstOutputMs ??= Math.max(0, now() - sentAt);
        if (turn?.state === "active") watch(e.kind);
        return;
      case "runtime_turn":
        adopt();
        return;
      case "steer_dropped":
        lost(e.id);
        return;
      case "task_started": {
        const had = tasks[e.taskId];
        const type = e.type || had?.type;
        const title = e.title || had?.title;
        const what = { ...(type ? { type } : {}), ...(title ? { title } : {}) };
        tasks[e.taskId] = { startedAt: had?.startedAt ?? now(), ...what };
        emit({ kind: "task", state: "started", taskId: e.taskId, ...what });
        void save().catch(report);
        return;
      }
      case "task_ended": {
        // Only background work this run saw start (a foreground task ends inside its turn).
        if (!tasks[e.taskId]) return;
        endTask({
          taskId: e.taskId,
          status: e.status,
          ...(e.summary ? { summary: e.summary } : {}),
        });
        return;
      }
      case "usage": {
        const key = e.session ?? "";
        const grew = (k: string, total: Tokens) => {
          const d = growth(total, totals.get(k));
          totals.delete(k);
          totals.set(k, { ...total });
          // Recent sessions' totals: a runtime's child sessions report under their own.
          if (totals.size > 64)
            totals.delete(totals.keys().next().value as string);
          return d;
        };
        const delta = grew(key, e.tokens);
        const own = e.own ? grew(`${key}\u0000own`, e.own) : undefined;
        if (turn?.state === "active") watch(e.kind);
        if (delta.input === 0 && delta.output === 0 && !delta.cost) return;
        if (turn) used = used ? addUsage(used, delta) : delta;
        const rest = own ? growth(delta, own) : undefined;
        emit({
          kind: "usage",
          turn: turn ? { ...turn } : null,
          tokens: delta,
          ...(e.session === undefined ? {} : { session: e.session }),
          ...(rest && (rest.input > 0 || rest.output > 0)
            ? { unattributed: rest }
            : {}),
        });
        return;
      }
      case "approval":
        approvals.add(e.requestId);
        asked.set(e.requestId, {
          type: e.type,
          since: now(),
          ...(turn ? { turn: turn.id } : {}),
        });
        clear("watchdog");
        emit({
          kind: "approval",
          turn: turn ? { ...turn } : null,
          requestId: e.requestId,
          type: e.type,
        });
        options.onApproval?.({ requestId: e.requestId, type: e.type }, turn);
        return;
      case "approval_answered":
        approvals.delete(e.requestId);
        unasked(turn, [e.requestId]);
        watch(e.kind);
        return;
      case "turn_ended":
      case "exited":
        if (e.kind === "exited") {
          loseTasks();
          giveUpSteers();
        }
        if (!turn) {
          unasked(null, asked.keys());
          if (e.kind === "exited") void driver.close().catch(report);
          return;
        }
        if (turn.state === "starting" || turn.id === taken) {
          early.push(e);
          return;
        }
        void finish(e).catch(report);
        return;
    }
  }

  /** Take up what the record says, and store what came of it. */
  async function recover() {
    const rec = await store.get();
    if (rec) {
      // This run may open turns otherwise than the one before: what it refused is tried again.
      wake = unrefuse(rec.wake);
      share(wake);
    }
    if (closed) {
      // It takes nothing up any more. Closed for good, that is stored with the wakes it had.
      if (rec && forgotten) await save();
      return;
    }
    /** Told once it is stored: a start that fails and is tried again tells it once. */
    const said: RunEvent[] = [];
    if (rec) {
      owed = rec.owed;
      // Background work dies with the runtime process: what was running is lost.
      const lost = Object.keys(rec.tasks ?? {});
      if (lost.length > 0) {
        owed = {
          since: owed?.since ?? now(),
          ended: [
            ...(owed?.ended ?? []),
            ...lost.map((taskId) => ({ taskId, status: "lost" as const })),
          ],
        };
        for (const taskId of lost)
          said.push({ kind: "task", state: "ended", taskId, status: "lost" });
      }
      const next = rec.next;
      // The turn that is `next` too was not sent: it is still to come.
      const t = rec.turn?.id === next?.turn.id ? null : rec.turn;
      if (t?.native)
        said.push({ kind: "recovered", turn: t, action: "dropped" });
      else if (t) {
        if (t.state === "starting")
          said.push({ kind: "recovered", turn: t, action: "dropped" });
        else if (t.attempt >= recoverAttempts) {
          said.push({ kind: "recovered", turn: t, action: "gave_up" });
        } else {
          follow = {
            turn: {
              ...t,
              attempt: t.attempt + 1,
              reason: "recover",
              state: "starting",
            },
            at: now(),
          };
          said.push({ kind: "recovered", turn: t, action: "resend" });
        }
      }
      if (next && !follow) {
        follow = next;
        said.push({ kind: "recovered", turn: next.turn, action: "restored" });
      }
      kept = follow;
      await save();
      for (const e of said) emit(e);
    }
  }

  return {
    async start() {
      if (started || closed) return;
      started = true;
      offs.push(driver.events(onDriver));
      if (options.counts)
        offs.push(
          options.counts.onFreed((by) => {
            if (
              by !== conversation &&
              held.some((h) => h.by === "auto_rate" || h.by === "agent_rate")
            )
              pump();
          }),
        );
      offs.push(
        inbox.on((ev) => {
          if (closed) return;
          if (ev.kind === "seen") {
            // Read elsewhere: it may be held no more.
            if (
              ev.reader === reader &&
              held.some((h) => h.stream === ev.stream)
            )
              pump();
            return;
          }
          if (ev.kind !== "appended") return;
          const s = ev.stream.id;
          if (ev.entry.author.id === reader) {
            if (ev.entry.kind === "message" && turn) {
              posted.add(s);
              posts.push({ stream: s, seq: ev.entry.seq });
            }
            return;
          }
          if (!ev.behind.includes(reader)) return;
          if (turn && (turn.state === "active" || turn.id === taken)) {
            notices.add(s);
            tellSoon();
          } else if (!turn) pump();
        }),
      );
      try {
        await recover();
      } catch (e) {
        // Not started, then: it can be again, and reads all of it anew.
        if (!closed) {
          for (const off of offs.splice(0)) off();
          follow = kept = null;
          owed = undefined;
          started = false;
        }
        throw e;
      }
      // With what came in meanwhile.
      loaded = true;
      pump();
    },

    async stop() {
      if (turn) await halt();
    },

    async close({ forget = false } = {}) {
      closed = true;
      forgotten ||= forget;
      for (const k of Object.keys(timers) as (keyof typeof timers)[]) clear(k);
      for (const off of offs.splice(0)) off();
      bg?.ctrl.abort();
      screening?.abort();
      if (turn) await driver.abort().catch(report);
      if (forget && started) await save().catch(report);
    },

    scope() {
      if (!turn) return null;
      const stream = chat ?? turn.focus[0];
      return {
        reader,
        turn: turn.id,
        ...(stream === undefined ? {} : { stream }),
        ...(turn.read?.length ? { read: turn.read } : {}),
      };
    },

    focus: () => turn?.focus ?? [],
    current: () => (turn ? { ...turn } : null),

    activity() {
      const at =
        !started || turn || ending || paused
          ? undefined
          : again || unsettled || !loaded
            ? now()
            : due;
      if (closed)
        return {
          turn: null,
          next: null,
          held: [],
          approvals: [],
          tasks: [],
          background: null,
        };
      return structuredClone({
        turn: turn ?? (ending && { ...ending, state: "ending" as const }),
        next: follow
          ? {
              id: follow.turn.id,
              reason: follow.turn.reason,
              focus: follow.turn.focus,
              attempt: follow.turn.attempt,
              at: follow.at,
            }
          : owed && !turn && !ending
            ? {
                reason: "runtime" as const,
                focus: [],
                attempt: 1,
                at: owed.since + policy.quietMs,
              }
            : null,
        ...(at === undefined ? {} : { due: at }),
        held,
        approvals: [...asked].map(([requestId, a]) => ({ requestId, ...a })),
        tasks: Object.entries(tasks).map(([taskId, t]) => ({
          taskId,
          ...t,
          ...(stopping.has(taskId)
            ? { stopping: true as const }
            : driver.stopTask
              ? { cancellable: true as const }
              : {}),
        })),
        background: bg
          ? {
              name: bg.name,
              startedAt: bg.startedAt,
              ...(bg.ctrl.signal.aborted
                ? { stopping: true as const }
                : { cancellable: true as const }),
            }
          : null,
      });
    },

    background(name, task) {
      queue.push({ name, task });
      pump();
    },

    cancel(work, { by, reason } = {}) {
      if (closed) return "not_found";
      const late = (key: string) =>
        over.has(key) ? "already_over" : "not_found";
      if ("taskId" in work) {
        const { taskId } = work;
        if (!Object.hasOwn(tasks, taskId)) return late(`task:${taskId}`);
        if (stopping.has(taskId)) return "already_over";
        if (!driver.stopTask) return "not_cancellable";
        stopTask(taskId, {
          ...(by === undefined ? {} : { by }),
          ...(reason === undefined ? {} : { reason }),
        });
        return "cancelled";
      }
      const job = bg;
      if (
        !job ||
        job.name !== work.name ||
        (work.startedAt !== undefined && job.startedAt !== work.startedAt)
      )
        return late(`idle:${work.name}`);
      if (job.ctrl.signal.aborted) return "already_over";
      job.ctrl.abort();
      emit({
        kind: "background",
        name: job.name,
        state: "cancelled",
        ...(by === undefined ? {} : { by }),
        ...(reason === undefined ? {} : { reason }),
      });
      return "cancelled";
    },

    poke: pump,

    pause(on) {
      if (paused === on) return;
      paused = on;
      if (on) {
        clear("wake");
        screening?.abort();
        return;
      }
      if (turn && notices.size > 0) tellSoon();
      pump();
    },

    on(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}

/** The failure an error names (`failure`, a string), as an adapter tags one: `refused`, say. */
function failureOf(e: unknown): string | undefined {
  if (typeof e !== "object" || e === null) return undefined;
  const f = (e as { failure?: unknown }).failure;
  return typeof f === "string" && f !== "" ? f : undefined;
}
