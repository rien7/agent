/**
 * The journal: what happened in each of an agent's recent turns, kept so a
 * turn can be gone over afterwards (why it ran, what it called, how it
 * ended, what it cost). One record per turn in a `KeyValue`, the newest
 * `keep` of them; older ones are deleted.
 *
 * A record is stored when its turn begins and when it ends. The steps
 * between are stored together, at most `flushMs` after the first of them: a
 * crash loses no more than that. `index` holds the turns' order, which their
 * keys do not say, and what `keep` counts; it changes with a turn's start.
 *
 * It records what the run and the tool path report, nothing more: no model
 * text (that is the runtime's own record), tool inputs masked as the call
 * path masks them. Token-shaped strings are taken out of a record in one
 * place, as it is stored or read (`clean`).
 */

import type { ReadSpan } from "@rien7/agent-inbox";
import type { RunEvent, Tokens, Turn } from "@rien7/agent-run";
import { addUsage } from "@rien7/agent-run";
import { maskDeep, type ToolEvent } from "@rien7/agent-tools";
import { kitDefaults } from "./defaults.ts";
import { isObject, isString, listOf } from "./shape.ts";
import { checkKv } from "./stores.ts";
import { turnErrorShape } from "./telemetry.ts";
import type { KeyValue, TurnScope } from "./types.ts";

export type JournalStep =
  | {
      at: string;
      kind: "tool";
      tool: string;
      outcome: string;
      summary: string;
      ms: number;
      /** The result was longer than the model reads: its length (`ToolEvent.cut`). Absent in records from before it was kept. */
      cut?: number;
    }
  | { at: string; kind: "notice"; streams: string[]; steered: boolean }
  | { at: string; kind: "approval"; requestId: string; type: string }
  /** `quietMs`, `last`: the run's (`RunEvent`). Absent in records from before they were kept. */
  | { at: string; kind: "stalled"; quietMs?: number; last?: string }
  | {
      at: string;
      kind: "task";
      state: "started" | "ended" | "cancelled";
      taskId: string;
      status?: string;
      /** `cancelled`: who did, when the host said. */
      by?: string;
    }
  | {
      at: string;
      kind: "recovered";
      action: "resend" | "dropped" | "gave_up" | "restored";
    };

export interface TurnJournal {
  turn: string;
  /** The agent's run it was of (`AgentOptions.runs`). Absent: the main one. */
  run?: string;
  reason: string;
  focus: string[];
  /** Sends of it so far (a resend counts up). */
  attempt: number;
  parent?: string;
  /** Its text, when it was a follow-up note. */
  note?: string;
  startedAt: string;
  /** Absent: it runs, or it is `abandoned`. */
  endedAt?: string;
  /**
   * It has no end, and nobody is running it: its process died, or its agent
   * was closed, in the middle of it. Only as it is read, by the journal of
   * the agent that runs: sent again after the restart, it is under way.
   */
  abandoned?: true;
  outcome?: string;
  failure?: string;
  why?: string;
  /** Of a turn that went wrong: its failure's class and `errorShape` of why, the same for each of its kind. */
  errorShape?: string;
  ms?: number;
  /** From a send to the first thing the model put out (`TurnEnd.firstOutputMs`): of the first send that got any. */
  firstOutputMs?: number;
  /** With what it cost, where the runtime prices it. */
  usage?: Tokens;
  /** The entries it was given, by stream: with its text, and steered in. */
  read?: ReadSpan[];
  /** The messages the agent posted while it ran, in order: known once it ended. */
  posted?: { stream: string; seq: number }[];
  /** What came next: a resend, a follow-up, nothing. */
  next?: "resend" | "follow_up" | "none";
  steps: JournalStep[];
  /** Steps left out past `maxSteps`. */
  dropped?: number;
}

/** One screening between turns: what each stream was let through as. */
export interface ScreenRecord {
  at: string;
  /** As in `TurnJournal`. */
  run?: string;
  results: Extract<RunEvent, { kind: "screened" }>["results"];
}

export interface Journal {
  /** Newest first. */
  list(o?: { limit?: number }): Promise<TurnJournal[]>;
  /** Screenings, newest first (the last `keep` of them). */
  screens(o?: { limit?: number }): Promise<ScreenRecord[]>;
  get(turn: string): Promise<TurnJournal | null>;
  /** `run`: of which of the agent's runs; null, the default: the main one. */
  run(event: RunEvent, run?: string | null): void;
  tool(event: ToolEvent, turn: TurnScope | null): void;
  /** What happened so far is stored. */
  flush(): Promise<void>;
  /** The same, and what still comes is stored at once: no timer is left. */
  close(): Promise<void>;
}

export interface JournalOptions {
  /** Turns kept (and screenings). Default: kitDefaults.journal.keep. */
  keep?: number;
  /** Steps kept per turn. Default: kitDefaults.journal.maxSteps. */
  maxSteps?: number;
  /** A running turn's steps are stored at most this long (ms) after the first unsaved one. 0: each at once. Default: kitDefaults.journal.flushMs. */
  flushMs?: number;
  now?: () => Date;
  /** Call `fn` once, `ms` from now; what it returns takes that back. Default: a timer that does not keep the process running. */
  after?: (ms: number, fn: () => void) => () => void;
}

const isTurn = (v: unknown): v is TurnJournal =>
  isObject(v) && isString(v.turn) && Array.isArray(v.steps);
const isScreen = (v: unknown): v is ScreenRecord =>
  isObject(v) && isString(v.at) && Array.isArray(v.results);

const timer = (ms: number, fn: () => void) => {
  const t = setTimeout(fn, ms);
  t.unref?.();
  return () => clearTimeout(t);
};

export function createJournal(kv: KeyValue, o: JournalOptions = {}): Journal {
  checkKv(kv);
  const keep = Math.max(0, o.keep ?? kitDefaults.journal.keep);
  const maxSteps = o.maxSteps ?? kitDefaults.journal.maxSteps;
  const flushMs = o.flushMs ?? kitDefaults.journal.flushMs;
  const after = o.after ?? timer;
  const now = () => (o.now ? o.now() : new Date()).toISOString();
  const live = new Map<string, TurnJournal>();
  /** Records with steps not stored yet, and the timer that will. */
  const unsaved = new Set<TurnJournal>();
  let disarm: (() => void) | null = null;
  let closed = false;
  let chain: Promise<void> = Promise.resolve();
  const later = (f: () => Promise<void>) => {
    if (keep > 0) chain = chain.then(f).catch(() => undefined);
  };
  const ids = async () => listOf(await kv.get("index"), isString);
  /** A record as it is stored and given out: nothing token-shaped in it. */
  const clean = (j: TurnJournal): TurnJournal => maskDeep(j);
  const get = async (turn: string) => {
    const found = live.get(turn) ?? (await kv.get(`turn/${turn}`));
    return isTurn(found) ? found : null;
  };
  /** A record for whoever reads the journal. */
  const read = async (turn: string) => {
    const j = await get(turn);
    if (!j) return null;
    const over = !j.endedAt && !live.has(turn);
    return { ...clean(j), ...(over ? { abandoned: true as const } : {}) };
  };
  /** The turn as the newest of the index; the ones past `keep` go. */
  const enter = async (turn: string) => {
    let old: string[] = [];
    const entered = (v: unknown) => {
      const list = listOf(v, isString).filter((x) => x !== turn);
      list.push(turn);
      old = list.splice(0, Math.max(0, list.length - keep));
      return list;
    };
    const drop = async () => {
      for (const x of old) await kv.put(`turn/${x}`, undefined);
    };
    // Before the index forgets them: nothing would find them after.
    entered(await kv.get("index"));
    await drop();
    await kv.update("index", entered);
    await drop();
  };
  const save = (j: TurnJournal) => {
    unsaved.delete(j);
    later(() => kv.put(`turn/${j.turn}`, clean(j)));
  };
  const saveAll = () => {
    disarm?.();
    disarm = null;
    for (const j of [...unsaved]) save(j);
  };
  const fresh = (t: Turn, of: { run?: string }, at: string): TurnJournal => ({
    turn: t.id,
    ...of,
    reason: t.reason,
    focus: [...t.focus],
    attempt: t.attempt,
    ...(t.parent ? { parent: t.parent } : {}),
    ...(t.note ? { note: t.note } : {}),
    ...(t.read?.length ? { read: t.read } : {}),
    startedAt: at,
    steps: [],
  });
  const step = (turn: string | undefined, s: JournalStep) => {
    const j = turn ? live.get(turn) : undefined;
    if (!j) return;
    if (j.steps.length >= maxSteps) j.dropped = (j.dropped ?? 0) + 1;
    else j.steps.push(s);
    unsaved.add(j);
    if (closed || flushMs <= 0) saveAll();
    // From the first of them: more steps do not put it off.
    else disarm ??= after(flushMs, saveAll);
  };
  return {
    async list(q = {}) {
      await chain;
      const list = (await ids()).reverse().slice(0, q.limit ?? keep);
      const out: TurnJournal[] = [];
      for (const id of list) {
        const j = await read(id);
        if (j) out.push(j);
      }
      return out;
    },
    async get(turn) {
      await chain;
      return read(turn);
    },
    async screens(q = {}) {
      await chain;
      const all = maskDeep(listOf(await kv.get("screens"), isScreen));
      return all.reverse().slice(0, q.limit ?? keep);
    },
    run(e, run = null) {
      const at = now();
      const of = run === null ? {} : { run };
      switch (e.kind) {
        case "turn_started": {
          const t = e.turn;
          const prior = live.get(t.id);
          const j: TurnJournal = prior
            ? {
                ...prior,
                attempt: t.attempt,
                ...(t.read?.length ? { read: t.read } : {}),
              }
            : fresh(t, of, at);
          delete j.endedAt;
          delete j.errorShape;
          delete j.next;
          live.set(t.id, j);
          if (prior) unsaved.delete(prior);
          // The index first: a record it does not name would never be deleted.
          later(() => enter(j.turn));
          save(j);
          return;
        }
        case "notice": {
          const j = live.get(e.turn.id);
          if (j && e.turn.read?.length) j.read = e.turn.read;
          return step(e.turn.id, {
            at,
            kind: "notice",
            streams: [...e.streams],
            steered: e.steered,
          });
        }
        case "steer_dropped": {
          // It can come after the turn's end.
          const { id, read } = e.turn;
          const reread = (j: TurnJournal) => {
            if (read?.length) j.read = read;
            else delete j.read;
          };
          const j = live.get(id);
          if (j) {
            reread(j);
            save(j);
          } else
            later(async () => {
              const kept = await get(id);
              if (!kept) return;
              reread(kept);
              await kv.put(`turn/${id}`, kept);
            });
          return;
        }
        case "approval":
          return step(e.turn?.id, {
            at,
            kind: "approval",
            requestId: e.requestId,
            type: e.type,
          });
        case "screened":
          later(() =>
            kv
              .update("screens", (v) =>
                [
                  ...listOf(v, isScreen),
                  { at, ...of, results: maskDeep(e.results) },
                ].slice(-keep),
              )
              .then(() => undefined),
          );
          return;
        case "task": {
          // Background work: noted in the turn running now (between turns, the owed turn says it).
          const cur = [...live.values()].find(
            (j) => !j.endedAt && j.run === of.run,
          );
          return step(cur?.turn, {
            at,
            kind: "task",
            state: e.state,
            taskId: e.taskId,
            ...(e.state === "cancelled"
              ? e.by === undefined
                ? {}
                : { by: e.by }
              : e.status
                ? { status: e.status }
                : {}),
          });
        }
        case "stalled":
          return step(e.turn.id, {
            at,
            kind: "stalled",
            quietMs: e.quietMs,
            last: e.last,
          });
        case "recovered":
          return step(e.turn.id, { at, kind: "recovered", action: e.action });
        case "turn_ended": {
          const end = e.end;
          // One that never started (its session would not open, say) is kept too: how it ended is all there is of it.
          const j =
            live.get(end.turn.id) ??
            (end.turn.state === "starting"
              ? fresh(end.turn, of, at)
              : undefined);
          if (!j) return;
          j.endedAt = at;
          j.outcome = end.outcome;
          if (end.failure) j.failure = end.failure;
          if (end.reason) j.why = end.reason;
          if (end.outcome !== "completed" && end.outcome !== "aborted")
            j.errorShape = turnErrorShape(end);
          j.ms = (j.ms ?? 0) + end.ms;
          if (end.firstOutputMs !== undefined)
            j.firstOutputMs ??= end.firstOutputMs;
          if (end.turn.read?.length) j.read = end.turn.read;
          if (end.posts?.length) j.posted = [...(j.posted ?? []), ...end.posts];
          if (end.usage)
            j.usage = j.usage ? addUsage(j.usage, end.usage) : end.usage;
          j.next = e.next ? (e.next.resend ? "resend" : "follow_up") : "none";
          save(j);
          // It is there since the start, unless that write failed.
          later(async () => {
            if (!(await ids()).includes(j.turn)) await enter(j.turn);
          });
          // A resend comes back as the same turn; anything else is over.
          if (!e.next?.resend) live.delete(j.turn);
          return;
        }
        default:
          return;
      }
    },
    tool(e, t) {
      if (e.kind !== "ended" || !t) return;
      step(t.turn, {
        at: new Date(e.at).toISOString(),
        kind: "tool",
        tool: e.tool,
        outcome: e.outcome,
        summary: e.summary,
        ms: e.ms,
        ...(e.cut ? { cut: e.cut.chars } : {}),
      });
    },
    flush() {
      saveAll();
      return chain;
    },
    close() {
      closed = true;
      saveAll();
      return chain;
    },
  };
}
