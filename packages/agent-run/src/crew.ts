/**
 * A crew: the lead agent hands work to workers that run on their own while
 * it keeps talking. Built from the inbox and runs; nothing else is stored.
 *
 * - A task is a stream (`kind: "task"`) of two members, the lead and its
 *   worker. Nobody else is in it: a worker reaches people only through the
 *   lead. The lead's messages there are the worker's instructions.
 * - A worker is another agent with its own run in chat mode on the task
 *   stream: the brief and later instructions are its turns' text, steered
 *   in while it works. The host starts it (`start`: the kit builds an
 *   agent, `startWorkerRun` a bare run); the crew only says when, and
 *   gives it the report reminder and what to watch. One level: workers
 *   do not start workers.
 * - The worker reports with `task_report`: `progress`, `question`, `done`
 *   with the result, `failed`. Reports are events, so they never wait on
 *   anyone (any `awaits` works); `taskClassify` wakes the lead for the last
 *   three. What to tell the person, if anything, is the lead's call, and an
 *   open question stays in its task list until answered. A report other
 *   than progress is held when the lead wrote since the worker last read.
 * - A worker whose turns end without a report is reminded once, then the
 * *   task is failed for it. Not while it waits on a person's answer asked
 *   for it elsewhere (`taskWaiting` in its stream, until `taskResumed`):
 *   the task is `waiting` meanwhile. Done, failed and stopped tasks release their
 *   worker; at most `max` run at once, the rest queue.
 * - A message to a finished task reopens it (`data.task: "reopened"`): it
 *   queues again, and its worker comes back on the same conversation, so it
 *   picks up where it left off.
 * - After a restart, `start` picks up every unfinished task from the record.
 */

import type {
  Block,
  ContextScope,
  ContextSource,
} from "@rien7/agent-context/core";
import {
  type Inbox,
  type InboxItem,
  type InboxScope,
  type Member,
  oneLine,
  ref,
  type StreamState,
  type ViewEntry,
} from "@rien7/agent-inbox";
import { defineTool, fail, ok, s, type Tool } from "@rien7/agent-tools";
import { runDefaults } from "./defaults.ts";
import type { Driver } from "./driver.ts";
import {
  createRun,
  type Run,
  type RunEngine,
  type RunEvent,
  type RunOptions,
  retryTransient,
  type TurnPolicy,
} from "./run.ts";
import type { RunStore } from "./store.ts";
import { defaultWakePolicy, type WakeClass } from "./wake.ts";

export const TASK_KIND = "task";
/** The crew itself, a system member of every task: it writes restarts and failures it saw. */
export const CREW: Member = { id: "crew", kind: "system", name: "crew" };

export type Report = "progress" | "question" | "done" | "failed";
export type TaskStatus =
  | "queued"
  | "running"
  /** Running, its work waiting on a person's answer (an approval asked for it). */
  | "waiting"
  | "question"
  | "done"
  | "failed"
  | "cancelled";

export interface Task {
  /** The task's stream id. */
  id: string;
  ref: string;
  title: string;
  worker: string;
  status: TaskStatus;
  startedAt: string;
  lastAt: string;
  /** The last report's text. */
  last?: string;
  /** The worker profile it was started with. */
  profile?: string;
  /** The stream the lead started it from (where people are asked on its behalf). */
  origin?: string;
}

/** What the crew says; every text can be replaced. */
export interface CrewText {
  /** A worker's turn ended without a report. */
  reminder(names: CrewToolNames): string;
  /** A worker resumes after a restart. */
  resume: string;
  /** A worker's stable context: its task and how to report. */
  worker(task: Task, names: CrewToolNames): string;
}

export interface CrewToolNames {
  start: string;
  send: string;
  stop: string;
  list: string;
  report: string;
}

export function crewToolNames(
  prefix: string = runDefaults.crew.prefix,
): CrewToolNames {
  return {
    start: `${prefix}task_start`,
    send: `${prefix}task_send`,
    stop: `${prefix}task_stop`,
    list: `${prefix}task_list`,
    report: `${prefix}task_report`,
  };
}

export const defaultCrewText: CrewText = {
  reminder: (n) =>
    `The turn ended without a report. Report with ${n.report}: done with the result, failed if it cannot be done, question if you need an answer, or progress and go on.`,
  resume:
    "This task was interrupted (a restart). Continue it: check what is already done before doing anything again.",
  worker: (t, n) =>
    `You work on one task, ${t.ref}: ${t.title}. The task's messages are your instructions; they come from the agent that gave it. You reach nobody else, and nobody else reaches you. Report with ${n.report}: progress as you go, question when you need an answer (then end your turn), done with the complete result, failed when it cannot be done.`,
};

/**
 * What the crew asks of the host to start one worker: an agent in chat mode
 * on the task stream (`chat: task.id`) with the report tool
 * (`workerTools`), the worker source, `policy` first among its turn
 * policies and `observe` on its run's events. How it is built (kit, by
 * hand with `startWorkerRun`) is the host's.
 */
export interface WorkerRequest {
  task: Task;
  /** The worker's context conversation. */
  conversation: string;
  /** The report reminder: first among the worker's turn policies. */
  policy: TurnPolicy;
  /** Every event of the worker's run, for the crew to release or fail it. */
  observe(event: RunEvent): void;
}

/** A started worker. */
export interface WorkerHandle {
  /** Stop its running turn. */
  stop(): Promise<void>;
  /** Release it (its run, its runtime session). */
  close(): Promise<void>;
}

export interface CrewOptions {
  inbox: Inbox;
  /** The lead's inbox reader. */
  lead: string;
  /** Start a worker, resolved once it runs. Workers do not start workers. */
  start(request: WorkerRequest): Promise<WorkerHandle>;
  /** Workers running at once. Default: runDefaults.crew.max. */
  max?: number;
  /** The worker member of a task; default `{ id: "worker:<task>", kind: "agent" }`. */
  worker?: (task: string) => Member;
  id?: () => string;
  /** Worker profiles the lead may choose from at `task_start` (name → what it is good for). */
  profiles?: Readonly<Record<string, { description: string }>>;
  /** The profile when the lead names none; default none. */
  choose?: (input: { title: string; brief: string }) => string | undefined;
  /** Tool name prefix. Default: runDefaults.crew.prefix (none). */
  prefix?: string;
  text?: Partial<CrewText>;
}

export type CrewEvent =
  | { kind: "task"; task: Task }
  | { kind: "error"; task?: string; error: string };

export interface Crew {
  /** Resume unfinished tasks from the record. */
  start(): Promise<void>;
  /** Stop every worker (tasks stay as they are, for the next start). */
  close(): Promise<void>;
  create(input: {
    title: string;
    brief: string;
    profile?: string;
    origin?: string;
  }): Promise<Task>;
  /** A message from the lead to the worker; to a finished task, it reopens it. */
  send(task: string, text: string): ReturnType<Inbox["append"]>;
  /** Stop a task; `by`: who stopped it (a person from a UI), for the timeline. */
  stop(task: string, reason?: string, options?: { by?: string }): Promise<void>;
  /** What happened in a task, oldest first: for a UI (metadata and text, no tool calls). */
  timeline(
    task: string,
    options?: { before?: number; limit?: number },
  ): Promise<TimelineItem[]>;
  /** Unfinished tasks; `all`: finished ones too. Oldest first. */
  list(options?: { all?: boolean }): Promise<Task[]>;
  get(task: string): Promise<Task | null>;
  /** `task_start`, `task_send`, `task_stop`, `task_list`, scope = the lead's run. */
  leadTools(): Tool<InboxScope>[];
  /** `task_report`, scope = a worker's run. */
  workerTools(): Tool<InboxScope>[];
  /** The lead's open tasks, one line each (turn, live). */
  leadSource(): ContextSource;
  /** For a worker: its task and how to report (stable). */
  workerSource(): ContextSource;
  on(listener: (e: CrewEvent) => void): () => void;
}

/**
 * One thing that happened in a task, as a UI shows it. `brief`: what the
 * task was started with; `instruction`: the lead's later messages;
 * `progress` … `failed`: the worker's reports (and the crew's failures);
 * `waiting` / `resumed`: on an answer asked for it elsewhere; `stopped`;
 * `restarted`: picked up after a restart.
 */
export interface TimelineItem {
  seq: number;
  at: string;
  kind:
    | "brief"
    | "instruction"
    | "progress"
    | "question"
    | "done"
    | "failed"
    | "waiting"
    | "resumed"
    | "stopped"
    | "restarted"
    | "reopened";
  text: string;
  /** Who: the lead, the worker, the crew, or whoever stopped it. */
  by: string;
}

const REPORTS: readonly Report[] = ["progress", "question", "done", "failed"];
const FINISHED = new Set<TaskStatus>(["done", "failed", "cancelled"]);
const reportOf = (e: { data?: Record<string, unknown> }) => {
  const r = e.data?.task;
  return typeof r === "string" ? r : undefined;
};

/** A worker's reports in `on` wake the lead now; else as `base`. Default `on`: runDefaults.taskClassify.on. */
export function taskClassify(
  base: (item: InboxItem) => WakeClass = defaultWakePolicy.classify,
  on: readonly Report[] = runDefaults.taskClassify.on,
): (item: InboxItem) => WakeClass {
  const wakes = new Set<string>(on);
  return (item) => {
    if (item.kind === TASK_KIND && item.unread > 0 && item.latest) {
      const r = reportOf(item.latest);
      if (r !== undefined && wakes.has(r)) return "person";
    }
    return base(item);
  };
}

const conversationOf = (task: string) => `task:${task}`;

/**
 * Data for an entry in a task stream: its worker waits on an answer asked
 * elsewhere (`id` names what it waits on), and when that wait is over.
 * Whoever asks for it writes them; the crew only reads them.
 */
export const taskWaiting = (id: string) => ({ task_waiting: { id } });
export const taskResumed = (id: string) => ({ task_resumed: { id } });
/** Data for an entry that stops the task (a person refused and stopped it from an ask elsewhere); `by` names who. */
export const taskStopped = (by?: string) => ({
  task: "cancelled",
  ...(by ? { by } : {}),
});

const waitOf = (e: { data?: Record<string, unknown> }) =>
  (e.data?.task_waiting as { id?: string } | undefined)?.id;
const resumeOf = (e: { data?: Record<string, unknown> }) =>
  (e.data?.task_resumed as { id?: string } | undefined)?.id;

/** What the worker still waits on, by the task stream's entries (oldest first). */
function waitingOn(entries: readonly ViewEntry[]): Set<string> {
  const open = new Set<string>();
  for (const e of entries) {
    const w = waitOf(e);
    if (w) open.add(w);
    const r = resumeOf(e);
    if (r) open.delete(r);
  }
  return open;
}

export function createCrew(options: CrewOptions): Crew {
  const { inbox, lead } = options;
  const max = options.max ?? runDefaults.crew.max;
  const names = crewToolNames(options.prefix);
  const text: CrewText = { ...defaultCrewText, ...options.text };
  let n = 0;
  const newId =
    options.id ??
    (() => `${Date.now().toString(36)}${(++n).toString(36)}`.slice(-12));
  const workerOf =
    options.worker ??
    ((task: string): Member => ({ id: `worker:${task}`, kind: "agent" }));
  const listeners = new Set<(e: CrewEvent) => void>();
  const live = new Map<string, WorkerHandle>();
  const queue: string[] = [];
  const retiring = new Set<string>();
  let closed = false;

  const emit = (e: CrewEvent) => {
    for (const l of listeners) l(e);
  };
  const report = (task: string | undefined, e: unknown) =>
    emit({
      kind: "error",
      ...(task === undefined ? {} : { task }),
      error: e instanceof Error ? e.message : String(e),
    });

  async function load(st: StreamState): Promise<Task | null> {
    if (st.kind !== TASK_KIND || !st.members.some((m) => m.id === lead))
      return null;
    const worker =
      st.members.find((m) => m.id !== lead && m.kind !== "system")?.id ?? "";
    const entries = await inbox.history(st.id, {
      before: st.seq + 1,
      limit: 200,
    });
    const first = (await inbox.history(st.id, { limit: 1 }))[0];
    let status: TaskStatus | undefined;
    let last: string | undefined;
    let leadSpoke = false;
    for (let i = entries.length - 1; i >= 0 && !status; i--) {
      const e = entries[i] as ViewEntry;
      const r = reportOf(e);
      if (r === undefined) {
        if (e.author.id === lead && e.kind === "message") leadSpoke = true;
        continue;
      }
      if (r === "cancelled") status = "cancelled";
      else if (r === "question") status = leadSpoke ? "running" : "question";
      else if (r === "done" || r === "failed") status = r;
      else status = "running";
      if (e.author.id !== lead) last = e.text;
    }
    status ??= "running";
    if (status === "running" && waitingOn(entries).size > 0) status = "waiting";
    if (status === "running" && !live.has(st.id) && queue.includes(st.id))
      status = "queued";
    const task: Task = {
      id: st.id,
      ref: ref.stream(st.id),
      title: st.title ?? st.id,
      worker,
      status,
      startedAt: first?.at ?? st.lastAt ?? "",
      lastAt: st.lastAt ?? first?.at ?? "",
    };
    if (last !== undefined) task.last = last;
    const profile = first?.data?.profile;
    if (typeof profile === "string") task.profile = profile;
    const origin = first?.data?.origin;
    if (typeof origin === "string") task.origin = origin;
    return task;
  }

  async function get(id: string) {
    const st = await inbox.stream(id);
    return st ? load(st) : null;
  }

  async function changed(id: string) {
    const t = await get(id).catch(() => null);
    if (t) emit({ kind: "task", task: t });
  }

  const resuming = new Set<string>();
  async function fill() {
    while (!closed && live.size < max && queue.length > 0) {
      const id = queue.shift() as string;
      const resumed = resuming.delete(id);
      await launch(id, resumed).catch((e) => report(id, e));
    }
  }

  async function launch(id: string, resumed = false) {
    const task = await get(id);
    if (!task || FINISHED.has(task.status) || live.has(id)) return;
    let pendingStatus: TaskStatus = task.status;
    const policy: TurnPolicy = (end) =>
      end.outcome === "completed" &&
      end.turn.reason !== "follow_up" &&
      pendingStatus === "running"
        ? { note: text.reminder(names) }
        : null;
    // The status reports move, for the reminder; asks for the worker pause it.
    // What it waits on starts from the record: a restart may come mid-wait.
    const st = await inbox.stream(id);
    const asks = st
      ? waitingOn(await inbox.history(id, { before: st.seq + 1, limit: 200 }))
      : new Set<string>();
    const off = inbox.on((ev) => {
      if (ev.kind !== "appended" || ev.stream.id !== id) return;
      const body = ev.entry.body;
      // Stopped from elsewhere (an ask's "deny and stop", a UI): the record says so.
      if (reportOf(body) === "cancelled" && ev.entry.author.id !== lead) {
        void halt(id).catch((err) => report(id, err));
        return;
      }
      const pending = waitOf(body);
      const settled = resumeOf(body);
      if (pending || settled) {
        if (pending) asks.add(pending);
        if (settled) asks.delete(settled);
        if (asks.size > 0) pendingStatus = "waiting";
        else if (pendingStatus === "waiting") pendingStatus = "running";
        void changed(id);
        return;
      }
      const rep = reportOf(body);
      if (asks.size > 0 && (rep === undefined || rep === "progress")) return;
      if (rep === undefined) {
        if (ev.entry.author.id === lead && ev.entry.kind === "message")
          pendingStatus = "running";
      } else if (rep === "progress") pendingStatus = "running";
      else if (rep === "question" || rep === "done" || rep === "failed")
        pendingStatus = rep;
    });
    let recovering = false;
    let started = false;
    const observe = (e: RunEvent) => {
      if (!started && e.kind === "recovered" && e.action === "resend")
        recovering = true;
      if (e.kind !== "turn_ended" || e.next) return;
      void (async () => {
        const t = await get(id);
        if (!t) return;
        if (FINISHED.has(t.status)) return retire(id);
        if (
          t.status === "running" &&
          (e.end.turn.reason === "follow_up" || e.end.outcome !== "completed")
        ) {
          await fileReport(
            id,
            "failed",
            e.end.outcome === "completed"
              ? "the worker stopped without a report"
              : `the worker's turn ${e.end.outcome}${e.end.reason ? `: ${e.end.reason}` : ""}`,
            { reason: e.end.outcome === "completed" ? "no_report" : "turn" },
          );
          await retire(id);
        }
      })().catch((err) => report(id, err));
    };
    // Known before it starts, so a turn that ends at once still releases it.
    const pending = options.start({
      task,
      conversation: conversationOf(id),
      policy,
      observe,
    });
    pending.catch(() => undefined);
    live.set(id, {
      stop: async () => (await pending).stop(),
      close: async () => {
        off();
        await (await pending).close();
      },
    });
    try {
      await pending;
    } catch (e) {
      off();
      live.delete(id);
      await fileReport(id, "failed", `could not start: ${e}`, {
        reason: "spawn",
      });
      await changed(id);
      return;
    }
    started = true;
    if (resumed && !recovering) {
      const c = await inbox.cursor(task.worker, id);
      const st = await inbox.stream(id);
      if (st && c.seen >= st.seq)
        await inbox.append(
          id,
          { author: CREW.id, body: { text: text.resume } },
          { basis: null },
        );
    }
    await changed(id);
  }

  /** Stop a task's live worker, after the record says it is stopped. */
  async function halt(id: string) {
    const qi = queue.indexOf(id);
    if (qi >= 0) queue.splice(qi, 1);
    const w = live.get(id);
    if (w) {
      await w.stop().catch((e) => report(id, e));
      await retire(id);
    } else await changed(id);
  }

  async function retire(id: string) {
    if (retiring.has(id)) return;
    const w = live.get(id);
    if (!w) return;
    retiring.add(id);
    try {
      live.delete(id);
      await w.close().catch((e) => report(id, e));
    } finally {
      retiring.delete(id);
    }
    await changed(id);
    await fill();
  }

  async function fileReport(
    id: string,
    status: Report,
    text: string,
    extra: Record<string, unknown> = {},
  ) {
    await inbox.append(
      id,
      {
        author: CREW.id,
        kind: "event",
        body: { text, data: { task: status, ...extra } },
      },
      { basis: null },
    );
  }

  const leadOnly = (scope: InboxScope) =>
    scope.reader === lead
      ? null
      : fail("denied", "only the lead agent manages tasks");

  const taskId = (target: string) =>
    target.startsWith("inbox:stream/")
      ? target.slice("inbox:stream/".length)
      : target;

  const line = (t: Task, now: string) => {
    const age = duration(Date.parse(now) - Date.parse(t.startedAt));
    const said = t.last === undefined ? "" : oneLine(t.last);
    const last = said
      ? ` · ${t.status === "question" ? "asks" : "last"}: ${said.length > 120 ? `${said.slice(0, 120)}…` : said}`
      : "";
    return `${t.ref} [${t.status}, ${age}] ${oneLine(t.title)}${last}`;
  };

  const crew: Crew = {
    async start() {
      closed = false;
      const streams = (await inbox.streams(lead)).filter(
        (st) => st.kind === TASK_KIND,
      );
      const open: Task[] = [];
      for (const st of streams) {
        const t = await load(st);
        if (t && !FINISHED.has(t.status) && !live.has(t.id)) open.push(t);
      }
      open.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
      for (const t of open)
        if (!queue.includes(t.id)) {
          queue.push(t.id);
          resuming.add(t.id);
        }
      await fill();
    },

    async close() {
      closed = true;
      queue.length = 0;
      for (const [id, w] of [...live]) {
        live.delete(id);
        await w.close().catch((e) => report(id, e));
      }
    },

    async create({ title, brief, profile: asked, origin }) {
      const profile = asked ?? options.choose?.({ title, brief });
      if (
        profile !== undefined &&
        options.profiles &&
        !Object.hasOwn(options.profiles, profile)
      )
        throw new Error(`no profile ${profile}`);
      const id = `task-${newId()}`;
      const worker = workerOf(id);
      await inbox.saveStream({
        id,
        kind: TASK_KIND,
        title,
        members: [{ id: lead, kind: "agent" }, worker, CREW],
        bindings: [],
      });
      await inbox.append(
        id,
        {
          author: lead,
          body: {
            text: brief,
            ...(profile === undefined && origin === undefined
              ? {}
              : {
                  data: {
                    ...(profile === undefined ? {} : { profile }),
                    ...(origin === undefined ? {} : { origin }),
                  },
                }),
          },
        },
        { basis: null },
      );
      queue.push(id);
      await fill();
      const t = (await get(id)) as Task;
      emit({ kind: "task", task: t });
      return t;
    },

    async send(task, text) {
      const id = taskId(task);
      const t = await get(id);
      const reopen = t !== null && FINISHED.has(t.status);
      const r = await inbox.append(id, {
        author: lead,
        body: { text, ...(reopen ? { data: { task: "reopened" } } : {}) },
      });
      if (reopen && r.status === "added" && !queue.includes(id)) {
        queue.push(id);
        await fill();
        await changed(id);
      }
      return r;
    },

    async stop(task, reason, o = {}) {
      const id = taskId(task);
      const qi = queue.indexOf(id);
      if (qi >= 0) queue.splice(qi, 1);
      const by = o.by && o.by !== lead ? ` by ${o.by}` : "";
      await inbox.append(
        id,
        {
          author: lead,
          kind: "event",
          body: {
            text: `stopped${by}${reason ? `: ${reason}` : ""}`,
            data: { task: "cancelled", ...(o.by ? { by: o.by } : {}) },
          },
        },
        { basis: null },
      );
      await halt(id);
    },

    async timeline(task, o = {}) {
      const id = taskId(task);
      const st = await inbox.stream(id);
      if (!st || st.kind !== TASK_KIND) return [];
      const entries = await inbox.history(id, {
        before: o.before ?? st.seq + 1,
        limit: o.limit ?? runDefaults.timeline.limit,
      });
      const out: TimelineItem[] = [];
      for (const e of entries) {
        const item = (kind: TimelineItem["kind"], by = e.author.id) =>
          out.push({ seq: e.seq, at: e.at, kind, text: e.text, by });
        const r = reportOf(e);
        if (r === "cancelled") {
          const by = e.data?.by;
          item("stopped", typeof by === "string" ? by : e.author.id);
        } else if (r === "reopened") item("reopened");
        else if (r !== undefined && (REPORTS as string[]).includes(r))
          item(r as TimelineItem["kind"]);
        else if (waitOf(e)) item("waiting");
        else if (resumeOf(e)) item("resumed");
        else if (e.author.id === lead && e.kind === "message")
          item(e.seq === 1 ? "brief" : "instruction");
        else if (e.author.id === CREW.id && e.text === text.resume)
          item("restarted");
      }
      return out;
    },

    async list(o = {}) {
      const out: Task[] = [];
      for (const st of await inbox.streams(lead)) {
        const t = await load(st);
        if (t && (o.all || !FINISHED.has(t.status))) out.push(t);
      }
      return out.sort((a, b) => a.startedAt.localeCompare(b.startedAt));
    },

    get: (task) => get(taskId(task)),

    leadTools() {
      const profiles = options.profiles ?? {};
      const listed = Object.entries(profiles);
      const description = `Hand a piece of work to a new worker. It runs on its own while you go on; you are told when it asks something, finishes or fails, and tell the person what they need to know. The brief is all the worker knows: include what it needs. Returns the task ref.${
        listed.length
          ? ` Workers come in profiles: ${listed.map(([k, v]) => `${k} (${v.description})`).join("; ")}.`
          : ""
      }`;
      const start = async (
        input: { title: string; brief: string; profile?: string },
        scope: InboxScope,
      ) => {
        const denied = leadOnly(scope);
        if (denied) return denied;
        if (
          input.profile !== undefined &&
          !Object.hasOwn(profiles, input.profile)
        )
          return fail("invalid_input", `no profile ${input.profile}`, {
            issues: [
              {
                path: "profile",
                message: `one of ${Object.keys(profiles).join(", ")}`,
              },
            ],
          });
        const t = await crew.create({
          ...input,
          ...(scope.stream === undefined ? {} : { origin: scope.stream }),
        });
        return ok(t, `Started ${t.ref} (${t.status}).`);
      };
      const title = s.string({ min: 1 }).describe("A short name for the task.");
      const brief = s
        .string({ min: 1 })
        .describe("What to do, with everything needed to do it.");
      const startTool = () =>
        listed.length
          ? defineTool({
              name: names.start,
              description,
              input: s.object({
                title,
                brief,
                profile: s
                  .enum(Object.keys(profiles) as [string, ...string[]])
                  .describe(
                    "Which kind of worker; default as the host decides.",
                  )
                  .optional(),
              }),
              effect: "write",
              run: (input, ctx: { scope: InboxScope }) =>
                start(input, ctx.scope),
            })
          : defineTool({
              name: names.start,
              description,
              input: s.object({ title, brief }),
              effect: "write",
              run: (input, ctx: { scope: InboxScope }) =>
                start(input, ctx.scope),
            });
      return [
        startTool(),
        defineTool({
          name: names.send,
          description:
            "Send a task's worker more instructions, or the answer to its question. Sent to a finished task, it reopens it: the same worker picks up where it left off.",
          input: s.object({
            task: s.string().describe("The task ref (inbox:stream/<id>)."),
            text: s.string({ min: 1 }),
          }),
          effect: "write",
          run: async (input, ctx) => {
            const denied = leadOnly(ctx.scope);
            if (denied) return denied;
            const t = await crew.get(input.task);
            if (!t) return fail("not_found", `no task ${input.task}`);
            const reopened = FINISHED.has(t.status);
            const r = await crew.send(t.id, input.text);
            if (r.status === "held")
              return fail("held", "the worker reported since you last read", {
                retry: "fix_input",
                details: { entries: r.entries.map((e) => e.text) },
              });
            return ok(
              { seq: r.entry.seq, ...(reopened ? { reopened: true } : {}) },
              reopened ? `Reopened ${t.ref}.` : "Sent.",
            );
          },
        }),
        defineTool({
          name: names.stop,
          description: "Stop a task: its worker is ended.",
          input: s.object({
            task: s.string().describe("The task ref (inbox:stream/<id>)."),
            reason: s.string().optional(),
          }),
          effect: "write",
          idempotent: true,
          run: async (input, ctx) => {
            const denied = leadOnly(ctx.scope);
            if (denied) return denied;
            const t = await crew.get(input.task);
            if (!t) return fail("not_found", `no task ${input.task}`);
            if (!FINISHED.has(t.status)) await crew.stop(t.id, input.reason);
            return ok({ task: t.ref }, "Stopped.");
          },
        }),
        defineTool({
          name: names.list,
          description:
            "List tasks: open ones, or all with `all`. A task's whole exchange reads with inbox_read on its ref.",
          input: s.object({ all: s.boolean().optional() }),
          effect: "read",
          idempotent: true,
          run: async (input, ctx) => {
            const denied = leadOnly(ctx.scope);
            if (denied) return denied;
            const tasks = await crew.list({ all: input.all ?? false });
            const now = new Date().toISOString();
            return ok(
              tasks,
              tasks.length
                ? tasks.map((t) => line(t, now)).join("\n")
                : "No tasks.",
            );
          },
        }),
      ];
    },

    workerTools() {
      return [
        defineTool({
          name: names.report,
          description:
            "Report on your task to the one who gave it. `progress`: where you are (does not interrupt). `question`: something you need answered; then end your turn, the answer comes as a message. `done`: the result, complete: it is all they get. `failed`: why it cannot be done.",
          input: s.object({
            status: s.enum(REPORTS),
            text: s.string({ min: 1 }),
          }),
          effect: "write",
          run: async (input, ctx) => {
            const stream = ctx.scope.stream;
            const t = stream ? await crew.get(stream) : null;
            if (!t || t.worker !== ctx.scope.reader)
              return fail("denied", "not working on a task");
            if (FINISHED.has(t.status))
              return fail("conflict", `${t.ref} is ${t.status}`);
            if (input.status !== "progress") {
              const c = await inbox.cursor(t.worker, t.id);
              const newer = (
                await inbox.history(t.id, { after: c.seen, limit: 50 })
              ).filter((e) => e.author.id !== t.worker && e.kind === "message");
              if (newer.length > 0) {
                await inbox.seen(t.worker, t.id, newer.at(-1)?.seq ?? c.seen);
                return fail(
                  "held",
                  "new instructions came since you last read; nothing was sent",
                  {
                    retry: "fix_input",
                    details: { entries: newer.map((e) => e.text) },
                  },
                );
              }
            }
            const r = await inbox.append(
              t.id,
              {
                author: t.worker,
                kind: "event",
                body: { text: input.text, data: { task: input.status } },
              },
              { basis: null },
            );
            void changed(t.id);
            return ok(
              { seq: r.status === "held" ? null : r.entry.seq },
              "Reported.",
            );
          },
        }),
      ];
    },

    leadSource() {
      return {
        id: "crew",
        async blocks(scope: ContextScope): Promise<Block[]> {
          if (scope.opening) return [];
          const tasks = await crew.list();
          if (tasks.length === 0) return [];
          return [
            {
              id: "crew.tasks",
              source: "crew",
              delivery: "turn",
              standing: "live",
              text: tasks.map((t) => line(t, scope.now)).join("\n"),
              summary: `${tasks.length} open task(s)`,
              attrs: {
                open: String(tasks.length),
                asking: String(
                  tasks.filter((t) => t.status === "question").length,
                ),
              },
            },
          ];
        },
      };
    },

    workerSource() {
      return {
        id: "crew",
        async blocks(scope: ContextScope): Promise<Block[]> {
          const prefix = "task:";
          if (!scope.conversation.startsWith(prefix)) return [];
          const t = await get(scope.conversation.slice(prefix.length));
          if (!t) return [];
          return [
            {
              id: "crew.task",
              source: "crew",
              delivery: "stable",
              text: text.worker(t, names),
              ref: t.ref,
            },
          ];
        },
      };
    },

    on(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return crew;
}

function duration(ms: number): string {
  const m = Math.max(0, Math.round(ms / 60_000));
  if (m < 60) return `${m}m`;
  const h = Math.floor(m / 60);
  return h < 48 ? `${h}h ${m % 60}m` : `${Math.floor(h / 24)}d`;
}

/** What `startWorkerRun` needs besides the request: the worker's runtime side. */
export interface WorkerRunParts {
  inbox: Inbox;
  engine: RunEngine;
  driver: Driver;
  source?: { commit(conversation: string): Promise<void> };
  store?: RunStore;
  /** More run options; `policies` come after the crew's reminder (default: transient retries). */
  run?: Partial<
    Omit<
      RunOptions,
      "reader" | "conversation" | "inbox" | "engine" | "driver" | "chat"
    >
  >;
}

/** A worker by hand (no kit): a run in chat mode on the task, wired as the request asks. */
export async function startWorkerRun(
  request: WorkerRequest,
  parts: WorkerRunParts,
): Promise<WorkerHandle & { run: Run }> {
  const run = createRun({
    ...parts.run,
    reader: request.task.worker,
    conversation: request.conversation,
    inbox: parts.inbox,
    engine: parts.engine,
    driver: parts.driver,
    chat: request.task.id,
    ...(parts.source ? { source: parts.source } : {}),
    ...(parts.store ? { store: parts.store } : {}),
    policies: [request.policy, ...(parts.run?.policies ?? [retryTransient()])],
  });
  const off = run.on(request.observe);
  await run.start();
  return {
    run,
    stop: () => run.stop(),
    close: async () => {
      off();
      await run.close();
    },
  };
}
