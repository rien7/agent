/**
 * The run: one agent's loop. It reads as one inbox reader, through one
 * context conversation, one runtime session at a time, one turn at a time.
 *
 * Everything that wakes the agent is an inbox entry; there is no side door.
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
 * verbatim), and background tasks that run while idle and give way to the
 * next turn.
 */

import type { Inbox, InboxItem } from "@rien7/agent-inbox";
import type { Driver, DriverEvent } from "./driver.ts";
import {
  memoryRunStore,
  type RunRecord,
  type RunStore,
  type Turn,
} from "./store.ts";
import {
  decide,
  defaultWakePolicy,
  emptyWakeState,
  noteWake,
  park,
  type WakePolicy,
  type WakeState,
} from "./wake.ts";

/** What the run needs from the context engine (`@rien7/agent-context`). */
export interface RunEngine {
  open?(conversation: string): Promise<unknown>;
  send(
    conversation: string,
    message: { id: string; text: string },
  ): Promise<unknown>;
  idle?(
    conversation: string,
    event: { kind: "turn_end"; queued: boolean } | { kind: "tick" },
  ): Promise<unknown>;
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
  /** Focused streams that waited on the reader when the turn began and got neither a post nor done. */
  unanswered: string[];
}

export interface FollowUp {
  /** Send the same turn again (same id: the engine replays it). */
  resend?: boolean;
  /** A new turn's text (a follow-up). */
  note?: string;
  focus?: string[];
  delayMs?: number;
}

/** Decides what comes after a turn; the first policy that answers wins. */
export type TurnPolicy = (end: TurnEnd) => FollowUp | null | undefined;

/** Remind once when a turn ended without answering what waited on the reader. */
export function answerReminder(): TurnPolicy {
  return (end) => {
    if (end.outcome !== "completed" || end.turn.reason === "follow_up")
      return null;
    if (end.unanswered.length === 0) return null;
    const refs = end.unanswered.map((s) => `inbox:stream/${s}`).join(", ");
    return {
      note: `The turn ended without a reply in ${refs}, where entries wait on you. Reply with message_post, or mark the stream done with inbox_done when no reply is needed.`,
      focus: end.unanswered,
    };
  };
}

/** Resend a turn that failed for a reason that passes (a rate limit, an overload, a crash). */
export function retryTransient(
  options: {
    failures?: readonly string[];
    backoffMs?: readonly number[];
    /** Most sends of one turn, the first included; default 3. */
    attempts?: number;
  } = {},
): TurnPolicy {
  const failures = options.failures ?? [
    "rate_limited",
    "overloaded",
    "provider",
    "runtime_exited",
  ];
  const backoff = options.backoffMs ?? [30_000, 120_000, 300_000];
  const attempts = options.attempts ?? 3;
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

export type RunEvent =
  | { kind: "turn_started"; turn: Turn }
  | { kind: "notice"; turn: Turn; streams: string[]; steered: boolean }
  | { kind: "turn_ended"; end: TurnEnd; next: FollowUp | null }
  | { kind: "stalled"; turn: Turn }
  | { kind: "parked"; streams: string[] }
  | { kind: "recovered"; turn: Turn; action: "resend" | "dropped" | "gave_up" }
  | { kind: "approval"; turn: Turn | null; requestId: string; type: string }
  | {
      kind: "background";
      name: string;
      state: "started" | "ended" | "preempted";
    }
  | { kind: "error"; error: string };

export interface RunOptions {
  /** The inbox reader the agent is. */
  reader: string;
  /** Its context conversation. */
  conversation: string;
  inbox: Inbox;
  engine: RunEngine;
  driver: Driver;
  /** The inbox context source: what it showed is committed once a turn starts. */
  source?: { commit(conversation: string): Promise<void> };
  wake?: Partial<WakePolicy>;
  /** Default: an answer reminder, then retries of transient failures. */
  policies?: readonly TurnPolicy[];
  store?: RunStore;
  /** A turn's text; default: which streams it is about (the content is in its context). */
  text?: (turn: Turn) => string;
  /** The runtime asks something during a turn: the host answers it (an approval card, say). */
  onApproval?: (
    request: { requestId: string; type: string },
    turn: Turn | null,
  ) => void;
  /** A turn quiet this long is stopped as stalled; default 15 min. */
  watchdogMs?: number;
  /** New entries during a turn are told after this long, together; default 300 ms. */
  noticeMs?: number;
  /** How long an abort may take before the session is replaced; default 3 s. */
  graceMs?: number;
  /** An idle tick for the engine (cold recycles) this often; default 10 min. 0: none. */
  tickMs?: number;
  /** Sends of a committed turn after restarts before giving up; default 2. */
  recoverAttempts?: number;
  now?: () => number;
  id?: () => string;
}

export interface Run {
  start(): Promise<void>;
  /** Stop the running turn. */
  stop(): Promise<void>;
  /** Stop everything and detach. */
  close(): Promise<void>;
  /** The tools' scope while a turn runs; null between turns. */
  scope(): { reader: string; stream?: string; turn: string } | null;
  /** The streams the current turn is about (for the inbox source's `focus`). */
  focus(): readonly string[];
  current(): Turn | null;
  /** Run `task` while idle; it is aborted (and given `graceMs`) when a turn is due. */
  background(name: string, task: (signal: AbortSignal) => Promise<void>): void;
  /** Decide again now (the host saw something the inbox did not report). */
  poke(): void;
  on(listener: (event: RunEvent) => void): () => void;
}

type Timer = ReturnType<typeof setTimeout>;

const defaultText = (turn: Turn) => {
  const refs = turn.focus.map((s) => `inbox:stream/${s}`).join(", ");
  return turn.focus.length > 0
    ? `${turn.focus.length} stream(s) need attention: ${refs}. Their new entries are in the context; read more with inbox_read, reply with message_post, mark a stream done with inbox_done.`
    : "Check the inbox.";
};

export function createRun(options: RunOptions): Run {
  const { reader, conversation, inbox, engine, driver } = options;
  const policy: WakePolicy = { ...defaultWakePolicy, ...options.wake };
  const policies = options.policies ?? [answerReminder(), retryTransient()];
  const store = options.store ?? memoryRunStore();
  const now = options.now ?? Date.now;
  let seq = 0;
  const newId =
    options.id ?? (() => `${conversation}:${Date.now().toString(36)}:${++seq}`);
  const watchdogMs = options.watchdogMs ?? 15 * 60_000;
  const noticeMs = options.noticeMs ?? 300;
  const graceMs = options.graceMs ?? 3_000;
  const tickMs = options.tickMs ?? 10 * 60_000;
  const recoverAttempts = options.recoverAttempts ?? 2;
  const listeners = new Set<(e: RunEvent) => void>();

  let wake: WakeState = emptyWakeState();
  let turn: Turn | null = null;
  let follow: { turn: Turn; at: number } | null = null;
  let pendingEnd: DriverEvent | null = null;
  let stalled = false;
  let started = false;
  let closed = false;
  let pumping = false;
  let again = false;
  const approvals = new Set<string>();
  const posted = new Set<string>();
  const notices = new Set<string>();
  let atStart: { waiting: Set<string>; done: Map<string, number> } = {
    waiting: new Set(),
    done: new Map(),
  };
  const queue: { name: string; task: (s: AbortSignal) => Promise<void> }[] = [];
  let bg: { name: string; ctrl: AbortController; done: Promise<void> } | null =
    null;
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
    for (const l of listeners) l(e);
  };
  const report = (e: unknown) =>
    emit({ kind: "error", error: e instanceof Error ? e.message : String(e) });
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
  const save = () => store.put({ turn, wake } satisfies RunRecord);

  function pump() {
    if (closed || !started) return;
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
        report(e);
      } finally {
        pumping = false;
      }
    })();
  }

  async function step() {
    if (closed || turn) return;
    clear("wake");
    const t = now();
    if (follow) {
      if (follow.at > t) {
        arm("wake", follow.at - t, pump);
        return;
      }
      const f = follow;
      follow = null;
      await preempt();
      await begin(f.turn, []);
      return;
    }
    const items = await inbox.list(reader);
    const d = decide(items, wake, t, policy);
    if (d.park.length > 0) {
      wake = park(wake, d.park);
      emit({ kind: "parked", streams: d.park.map((p) => p.stream) });
      await save();
    }
    if (d.wake) {
      await preempt();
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
    if (d.nextAt !== undefined) arm("wake", d.nextAt - t, pump);
    startBackground();
    if (tickMs > 0 && !timers.tick)
      arm("tick", tickMs, () => {
        if (!turn && engine.idle)
          void engine.idle(conversation, { kind: "tick" }).catch(report);
        pump();
      });
  }

  async function begin(t: Turn, items: readonly InboxItem[]) {
    turn = { ...t, state: "starting" };
    stalled = false;
    pendingEnd = null;
    posted.clear();
    approvals.clear();
    const fresh = t.reason === "person" || t.reason === "auto";
    if (fresh) {
      const done = new Map<string, number>();
      for (const s of t.focus)
        done.set(s, (await inbox.cursor(reader, s)).done);
      atStart = {
        waiting: new Set(
          items
            .filter((i) => t.focus.includes(i.stream) && i.waiting > 0)
            .map((i) => i.stream),
        ),
        done,
      };
    }
    await save();
    const id = turn.id;
    try {
      if (engine.open) await engine.open(conversation);
      await driver.bind();
      await engine.send(conversation, {
        id,
        text: t.note ?? options.text?.(t) ?? defaultText(t),
      });
      await driver.bind();
    } catch (e) {
      if (turn?.id === id)
        await finish({
          kind: "turn_ended",
          outcome: "failed",
          failure: "unknown",
          reason: e instanceof Error ? e.message : String(e),
        });
      return;
    }
    if (turn?.id !== id) return;
    turn.state = "active";
    try {
      await options.source?.commit(conversation);
    } catch (e) {
      report(e);
    }
    await save();
    emit({ kind: "turn_started", turn: { ...turn } });
    watch();
    if (pendingEnd) {
      const e = pendingEnd;
      pendingEnd = null;
      await finish(e);
    }
  }

  function watch() {
    if (!turn || approvals.size > 0) {
      clear("watchdog");
      return;
    }
    arm("watchdog", watchdogMs, () => {
      if (!turn) return;
      stalled = true;
      emit({ kind: "stalled", turn: { ...turn } });
      void halt();
    });
  }

  /** Abort the turn; replace the session when the abort does not end it in time. */
  async function halt() {
    const t = turn;
    if (!t) return;
    t.state = "stopping";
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
        await finish({
          kind: "turn_ended",
          outcome: "aborted",
          reason: "did not stop in time",
        });
      })();
    });
  }

  async function finish(e: DriverEvent) {
    const t = turn;
    if (!t) return;
    turn = null;
    for (const k of ["watchdog", "notice", "grace"] as const) clear(k);
    notices.clear();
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
      unanswered,
    };
    if (outcome === "exited") await driver.close().catch(report);
    if (engine.idle)
      await engine
        .idle(conversation, { kind: "turn_end", queued: false })
        .catch(report);
    let next: FollowUp | null = null;
    for (const p of policies) {
      const f = p(end);
      if (f) {
        next = f;
        break;
      }
    }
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
            },
            at,
          };
    }
    await save();
    emit({ kind: "turn_ended", end, next });
    pump();
  }

  async function notify() {
    const t = turn;
    if (!t || t.state !== "active") return;
    const streams = [...notices];
    notices.clear();
    const items = (await inbox.list(reader)).filter(
      (i) => streams.includes(i.stream) && i.untold > 0,
    );
    if (items.length === 0 || turn?.id !== t.id) return;
    const lines = items.map(
      (i) =>
        `${i.ref}: ${i.untold} new${i.waiting > 0 ? `, ${i.waiting} waiting on you` : ""}${i.title ? ` (${i.title})` : ""}`,
    );
    const steered = await driver
      .steer(`New in the inbox (read with inbox_read):\n${lines.join("\n")}`)
      .catch(() => false);
    if (steered)
      for (const i of items) await inbox.tell(reader, i.stream, i.seq);
    emit({
      kind: "notice",
      turn: { ...t },
      streams: items.map((i) => i.stream),
      steered,
    });
  }

  function startBackground() {
    if (bg || turn || closed) return;
    const next = queue.shift();
    if (!next) return;
    const ctrl = new AbortController();
    emit({ kind: "background", name: next.name, state: "started" });
    const job = {
      name: next.name,
      ctrl,
      done: next
        .task(ctrl.signal)
        .catch(report)
        .finally(() => {
          if (bg === job) bg = null;
          emit({ kind: "background", name: next.name, state: "ended" });
          pump();
        }),
    };
    bg = job;
  }

  async function preempt() {
    const job = bg;
    if (!job) return;
    job.ctrl.abort();
    emit({ kind: "background", name: job.name, state: "preempted" });
    let timer: Timer | undefined;
    const late = await Promise.race([
      job.done.then(() => false),
      new Promise<boolean>((r) => {
        timer = setTimeout(() => r(true), graceMs);
      }),
    ]);
    if (timer) clearTimeout(timer);
    if (late) await driver.close().catch(report);
    if (bg === job) bg = null;
  }

  function onDriver(e: DriverEvent) {
    if (closed) return;
    switch (e.kind) {
      case "activity":
        if (turn?.state === "active") watch();
        return;
      case "approval":
        approvals.add(e.requestId);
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
        watch();
        return;
      case "turn_ended":
      case "exited":
        if (!turn) {
          if (e.kind === "exited") void driver.close().catch(report);
          return;
        }
        if (turn.state === "starting") {
          pendingEnd = e;
          return;
        }
        void finish(e).catch(report);
        return;
    }
  }

  return {
    async start() {
      if (started) return;
      started = true;
      offs.push(driver.events(onDriver));
      offs.push(
        inbox.on((ev) => {
          if (ev.kind !== "appended" || closed) return;
          const s = ev.stream.id;
          if (ev.entry.author.id === reader) {
            if (ev.entry.kind === "message" && turn) posted.add(s);
            return;
          }
          if (!ev.behind.includes(reader)) return;
          if (turn?.state === "active") {
            notices.add(s);
            if (!timers.notice)
              arm("notice", noticeMs, () => void notify().catch(report));
          } else if (!turn) pump();
        }),
      );
      const rec = await store.get();
      if (rec) {
        wake = rec.wake;
        const t = rec.turn;
        if (t) {
          if (t.state === "starting")
            emit({ kind: "recovered", turn: t, action: "dropped" });
          else if (t.attempt >= recoverAttempts) {
            emit({ kind: "recovered", turn: t, action: "gave_up" });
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
            emit({ kind: "recovered", turn: t, action: "resend" });
          }
          await store.put({ turn: null, wake });
        }
      }
      pump();
    },

    async stop() {
      if (turn) await halt();
    },

    async close() {
      closed = true;
      for (const k of Object.keys(timers) as (keyof typeof timers)[]) clear(k);
      for (const off of offs.splice(0)) off();
      bg?.ctrl.abort();
      if (turn) await driver.abort().catch(report);
    },

    scope() {
      if (!turn) return null;
      const stream = turn.focus[0];
      return stream === undefined
        ? { reader, turn: turn.id }
        : { reader, stream, turn: turn.id };
    },

    focus: () => turn?.focus ?? [],
    current: () => (turn ? { ...turn } : null),

    background(name, task) {
      queue.push({ name, task });
      pump();
    },

    poke: pump,

    on(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
}
