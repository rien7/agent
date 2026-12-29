/**
 * The journal: what happened in each of an agent's recent turns, kept so a
 * turn can be gone over afterwards (why it ran, what it called, how it
 * ended, what it cost). One record per turn in a `KeyValue`, the newest
 * `keep` of them; older ones are deleted.
 *
 * It records what the run and the tool path report, nothing more: no model
 * text (that is the runtime's own record), tool inputs masked as the call
 * path masks them.
 */

import type { RunEvent, Tokens } from "@rien7/agent-run";
import { addUsage } from "@rien7/agent-run";
import type { ToolEvent } from "@rien7/agent-tools";
import { kitDefaults } from "./defaults.ts";
import type { KeyValue, TurnScope } from "./types.ts";

export type JournalStep =
  | {
      at: string;
      kind: "tool";
      tool: string;
      outcome: string;
      summary: string;
      ms: number;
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
  reason: string;
  focus: string[];
  /** Sends of it so far (a resend counts up). */
  attempt: number;
  parent?: string;
  /** Its text, when it was a follow-up note. */
  note?: string;
  startedAt: string;
  endedAt?: string;
  outcome?: string;
  failure?: string;
  why?: string;
  ms?: number;
  usage?: Tokens;
  /** What came next: a resend, a follow-up, nothing. */
  next?: "resend" | "follow_up" | "none";
  steps: JournalStep[];
  /** Steps left out past `maxSteps`. */
  dropped?: number;
}

/** One screening between turns: what each stream was let through as. */
export interface ScreenRecord {
  at: string;
  results: Extract<RunEvent, { kind: "screened" }>["results"];
}

export interface Journal {
  /** Newest first. */
  list(o?: { limit?: number }): Promise<TurnJournal[]>;
  /** Screenings, newest first (the last `keep` of them). */
  screens(o?: { limit?: number }): Promise<ScreenRecord[]>;
  get(turn: string): Promise<TurnJournal | null>;
  run(event: RunEvent): void;
  tool(event: ToolEvent, turn: TurnScope | null): void;
  /** Writes so far are stored. */
  flush(): Promise<void>;
}

export function createJournal(
  kv: KeyValue,
  o: { keep?: number; maxSteps?: number; now?: () => Date } = {},
): Journal {
  const keep = o.keep ?? kitDefaults.journal.keep;
  const maxSteps = o.maxSteps ?? kitDefaults.journal.maxSteps;
  const now = () => (o.now ? o.now() : new Date()).toISOString();
  const live = new Map<string, TurnJournal>();
  let chain: Promise<void> = Promise.resolve();
  const later = (f: () => Promise<void>) => {
    chain = chain.then(f).catch(() => undefined);
  };
  const ids = async () =>
    ((await kv.get("index")) as string[] | undefined) ?? [];
  const get = async (turn: string) =>
    live.get(turn) ??
    ((await kv.get(`turn/${turn}`)) as TurnJournal | undefined) ??
    null;
  const save = (j: TurnJournal) =>
    later(async () => {
      await kv.put(`turn/${j.turn}`, j);
      const list = (await ids()).filter((x) => x !== j.turn);
      list.push(j.turn);
      for (const old of list.splice(0, Math.max(0, list.length - keep)))
        await kv.put(`turn/${old}`, undefined);
      await kv.put("index", list);
    });
  const step = (turn: string | undefined, s: JournalStep) => {
    const j = turn ? live.get(turn) : undefined;
    if (!j) return;
    if (j.steps.length >= maxSteps) j.dropped = (j.dropped ?? 0) + 1;
    else j.steps.push(s);
    save(j);
  };
  return {
    async list(q = {}) {
      await chain;
      const list = (await ids()).reverse().slice(0, q.limit ?? keep);
      const out: TurnJournal[] = [];
      for (const id of list) {
        const j = await get(id);
        if (j) out.push(j);
      }
      return out;
    },
    async get(turn) {
      await chain;
      return get(turn);
    },
    async screens(q = {}) {
      await chain;
      const all =
        ((await kv.get("screens")) as ScreenRecord[] | undefined) ?? [];
      return all.reverse().slice(0, q.limit ?? keep);
    },
    run(e) {
      const at = now();
      switch (e.kind) {
        case "turn_started": {
          const t = e.turn;
          const prior = live.get(t.id);
          const j: TurnJournal = prior
            ? { ...prior, attempt: t.attempt }
            : {
                turn: t.id,
                reason: t.reason,
                focus: [...t.focus],
                attempt: t.attempt,
                ...(t.parent ? { parent: t.parent } : {}),
                ...(t.note ? { note: t.note } : {}),
                startedAt: at,
                steps: [],
              };
          delete j.endedAt;
          delete j.next;
          live.set(t.id, j);
          save(j);
          return;
        }
        case "notice":
          return step(e.turn.id, {
            at,
            kind: "notice",
            streams: [...e.streams],
            steered: e.steered,
          });
        case "approval":
          return step(e.turn?.id, {
            at,
            kind: "approval",
            requestId: e.requestId,
            type: e.type,
          });
        case "screened":
          later(async () => {
            const all =
              ((await kv.get("screens")) as ScreenRecord[] | undefined) ?? [];
            all.push({ at, results: e.results });
            await kv.put("screens", all.slice(-keep));
          });
          return;
        case "task": {
          // Background work: noted in the turn running now (between turns, the owed turn says it).
          const cur = [...live.values()].find((j) => !j.endedAt);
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
          const j = live.get(end.turn.id);
          if (!j) return;
          j.endedAt = at;
          j.outcome = end.outcome;
          if (end.failure) j.failure = end.failure;
          if (end.reason) j.why = end.reason;
          j.ms = (j.ms ?? 0) + end.ms;
          if (end.usage)
            j.usage = j.usage ? addUsage(j.usage, end.usage) : end.usage;
          j.next = e.next ? (e.next.resend ? "resend" : "follow_up") : "none";
          save(j);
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
      });
    },
    flush: () => chain,
  };
}
