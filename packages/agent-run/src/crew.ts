/**
 * A crew: the lead agent hands work to workers that run on their own while
 * it keeps talking. Built from the inbox and runs; nothing else is stored.
 *
 * - A task is a stream (`kind: "task"`) of two members, the lead and its
 *   worker. Nobody else is in it. The lead's messages there are the worker's
 *   instructions, and so is what someone else says to it (`send` with `by`):
 *   the crew writes that, in their name and their words.
 * - A worker is another agent with its own run in chat mode on the task
 *   stream: the brief and later instructions are its turns' text, steered
 *   in while it works. The host starts it (`start`: the kit builds an
 *   agent, `startWorkerRun` a bare run); the crew only says when, and
 *   gives it the report reminder and what to watch. One level: workers
 *   do not start workers.
 * - The worker reports with `task_report`: `progress`, `question`, `done`
 *   with the result, `failed`. Reports are events, so they never wait on
 *   anyone (any `awaits` works); `taskClassify` wakes the lead for the last
 *   three, and for a stop that was not its own. What to tell the person, if
 *   anything, is the lead's call. A report other than progress is held when
 *   someone wrote to the worker since it last read.
 * - A question goes to the people of the task's origin, as the worker wrote
 *   it, where the host says how (`questions`) and somebody there may answer;
 *   the task is `waiting` until it has an answer. Else it is the lead's to
 *   answer, and stays in its task list until it does. Either way one answer
 *   settles it, the first written in the task's stream: it has the
 *   question's key (`answer:<id>`), and the inbox takes a key once.
 * - A worker whose turns end without a report is reminded once, then the
 *   task is failed for it. Not while it waits on a person's answer asked
 *   for it elsewhere (`taskWaiting` in its stream, until `taskResumed`):
 *   the task is `waiting` meanwhile. Done, failed and stopped tasks release their
 *   worker; at most `max` run at once, the rest queue.
 * - A message to a finished task reopens it (`data.task: "reopened"`): it
 *   queues again, and its worker comes back on the same conversation, so it
 *   picks up where it left off.
 * - A round of a task (from its brief, or from what reopened it) ends once:
 *   every entry that ends it (`done`, `failed`, a stop) has the round's key
 *   (`taskEndKey`), so of two at the same moment the inbox takes the first,
 *   and the other finds it there.
 * - After a restart, `start` picks up every unfinished task from the record.
 * - A lead with several runs (`Task.run`): a task is of the one that started
 *   it, which alone is told of it, and lists and steers its own. The main
 *   run lists and steers them all. What a worker asks goes to the run that
 *   started it and never to people: whom it may ask is that run's to know.
 */

import type {
  Block,
  ContextScope,
  ContextSource,
} from "@rien7/agent-context/core";
import {
  type AppendResult,
  type Attachment,
  type Binding,
  type Delivery,
  type Entry,
  entryText,
  type Inbox,
  InboxError,
  type InboxItem,
  type InboxScope,
  inboxText,
  type Member,
  oneLine,
  type ReadSpan,
  ref,
  type Stream,
  type StreamState,
  type ViewEntry,
  writer,
} from "@rien7/agent-inbox";
import {
  defineTool,
  fail,
  ok,
  s,
  type Tool,
  type ToolResult,
} from "@rien7/agent-tools";
import { runDefaults } from "./defaults.ts";
import type { Driver } from "./driver.ts";
import {
  createRun,
  type Run,
  type RunEngine,
  type RunEvent,
  type RunOptions,
  resendOverflow,
  retryTransient,
  type TurnPolicy,
} from "./run.ts";
import type { RunStore } from "./store.ts";
import { defaultWakePolicy, type WakeClass } from "./wake.ts";

export const TASK_KIND = "task";
/** The crew itself, a system member of every task: it writes restarts, failures it saw, and what others than the lead said or stopped. */
export const CREW: Member = { id: "crew", kind: "system", name: "crew" };

export type Report = "progress" | "question" | "done" | "failed";
export type TaskStatus =
  | "queued"
  | "running"
  /** Running, its work waiting on a person's answer (an approval asked for it, a question of its own). */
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
  /** What it was filed under when it was started (`create`): an id of the host's. */
  mount?: string;
  /** The lead's run that started it, where that is not its main one. */
  run?: string;
  /** Its worker's questions that people were asked and nobody answered yet. */
  asked?: { id: string; text: string }[];
  /** What others than the lead said to its worker since the lead last wrote there, oldest first. */
  told?: Told[];
}

/** Who said something to a worker. `name`: as the task's origin knows them. */
export interface Teller {
  id: string;
  name?: string;
}

/** Something said to a worker by someone other than the lead. */
export interface Told {
  seq: number;
  by: Teller;
  /** Their words, as written. */
  text: string;
  /** The question it answers. */
  question?: string;
}

/** A worker's question, for people to answer. */
export interface TaskQuestion {
  /** Names it within its task. */
  id: string;
  /** The task's stream id. */
  task: string;
  /** The task's title. */
  title: string;
  /** What goes above the question where it is read as text: whose it is (`CrewText.asking`). */
  heading: string;
  worker: string;
  /** Where people are asked: the task's origin. */
  origin: string;
  /** How far the origin went when it was asked: the ask comes after. */
  since: number;
  /** The worker's words. */
  text: string;
  /** Labels to choose from; none: an answer is free text. */
  options: readonly string[];
  /** The one of `options` the worker would choose. */
  recommended?: string;
  /** Own words answer it too. */
  freeText: boolean;
}

/** What a person answered to a question. */
export interface TaskAnswer {
  by: Teller;
  /** The option's label, or their words as written. */
  text: string;
  attachments?: readonly Attachment[];
  /** The entry it was given in. */
  from?: { stream: string; seq: number };
}

/**
 * How a worker's question is put to people (`CrewOptions.questions`): the
 * host's, since the crew knows no asks. The kit's is `questionAsks`. The crew
 * decides what is asked, and which answer counts.
 */
export interface AskPeople {
  /** Ask in `q.origin`. Asked again, it is the same ask. False: nobody there can be asked. */
  ask(q: TaskQuestion): Promise<boolean>;
  /** The answer to `q` that is given there already, if one is. */
  answer(q: TaskQuestion): Promise<TaskAnswer | null>;
  /**
   * What an entry of any stream replies to, if that is a question asked here
   * and a person wrote it. `answer`: absent when it is none (words where
   * only an option is one).
   */
  read(
    entry: Entry,
  ): Promise<{ task: string; question: string; answer?: TaskAnswer } | null>;
  /**
   * `q` is over: answered, or nobody waits for it any more (`closed`); `line`
   * says how. `elsewhere`: who answered, when not by a reply to the ask.
   * Nothing asked, or closed before: nothing to do.
   */
  close(
    q: TaskQuestion,
    end: { done: "answered" | "closed"; line: string; elsewhere?: string },
  ): Promise<void>;
  /**
   * The question whose end an outside chat could not be shown (a delivery
   * that failed: a bridge that cannot edit, say), if people there do not see
   * it otherwise.
   */
  unshown(d: Delivery): Promise<{ task: string; question: string } | null>;
  /**
   * Say how `q` ended: in reply to `to`, an entry that came too late, or to
   * the ask, in the one chat `only`. Said once per `key`.
   */
  say(
    q: TaskQuestion,
    line: string,
    how: { key: string } & (
      | { to: { seq: number; author: string } }
      | { only: Binding }
    ),
  ): Promise<void>;
}

/** How a question people were asked ended. `relayed`: the lead was asked instead. */
export type QuestionEnd =
  | { why: "answered"; by: Teller; text: string }
  | { why: "done" | "failed" | "cancelled" | "relayed" };

/** What the crew says; every text can be replaced. */
export interface CrewText {
  /** A worker's turn ended without a report. */
  reminder(names: CrewToolNames): string;
  /** A worker resumes after a restart. */
  resume: string;
  /** A task was reopened before its last worker was gone: that one had read the lead's message, and its turn was dropped. What the lead said follows (`quoted`). */
  reopened: string;
  /** A worker's stable context: its task and how to report. */
  worker(task: Task, names: CrewToolNames): string;
  /** What was said in `stream`, as written, after a brief or an instruction; `left`: older entries left out. */
  quoted(stream: string, entries: readonly ViewEntry[], left: number): string;
  /** What a worker reads when someone other than the lead tells it something. */
  instruction(by: Teller, said: string): string;
  /** What a worker reads when its question is answered: by the lead (null), or by someone else. */
  answer(by: Teller | null, said: string, question: string): string;
  /** A question's options, under it, where it is read as text in the task's stream. */
  options(labels: readonly string[], recommended: string | undefined): string;
  /** Above a question where people are asked it: which task asks. Empty: nothing. */
  asking(task: { ref: string; title: string }): string;
  /** An ask's last line once its question was answered. */
  answered(by: Teller, said: string): string;
  /** An ask's last line when nobody waits for its answer any more: its task ended so, or the lead was asked instead (`relayed`). */
  unanswered(why: "done" | "failed" | "cancelled" | "relayed"): string;
  /** To a person who replied to a question that was over. */
  late(end: QuestionEnd): string;
  /** In the lead's task list: a question people were asked, with the id by which it can answer it. */
  listAsked(question: { id: string; text: string }): string;
  /** In the lead's task list: what someone told the worker, or answered (`question`). */
  listTold(by: Teller, said: string, question: string | undefined): string;
}

/** Entries of a stream (by seq) to go with a brief or an instruction as written, with their files. */
export interface Quote {
  stream: string;
  seqs: readonly number[];
}

/** The lead's tools' scope: the inbox scope and the entries its turn was given (the run's `scope().read`). */
export interface LeadScope extends InboxScope {
  read?: readonly ReadSpan[];
  /** What the call is for, by the host's id: a task it starts is filed under it, and a list is of those that are. */
  mount?: string;
  /** The lead's run whose turn it is; absent: its main one. Another has its own tasks only. */
  run?: string;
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
  reopened:
    "This task had ended and was reopened. The turn that was to answer the message below was dropped before it was finished. Take the message up: check what is already done before doing anything again.",
  worker: (t, n) =>
    `You work on one task, ${t.ref}: ${t.title}. The task's messages are your instructions. They come from the agent that gave it, or from someone else where they say so; act on those too. An answer to a question of yours says which it answers. You reach nobody but by your reports. Report with ${n.report}: progress as you go, question when you need an answer (then end your turn), done with the complete result, failed when it cannot be done.`,
  quoted: (stream, entries, left) =>
    [
      `As written in ${ref.stream(stream)}${left > 0 ? ` (${left} earlier left out)` : ""}:`,
      ...entries.map((e) => {
        const files = e.attachments?.length
          ? ` [files: ${e.attachments.map((a) => oneLine(a.name)).join(", ")}]`
          : "";
        return `#${e.seq} ${e.at} ${writer(e)}: ${entryText(e.text)}${files}`;
      }),
    ].join("\n"),
  instruction: (by, said) => `From ${called(by)}:\n${said}`,
  answer: (by, said, question) =>
    `${by ? `${called(by)} answered` : "The answer to"} your question "${short(question)}":\n${said}`,
  asking: (task) => `Task "${oneLine(task.title)}" asks:`,
  options: (labels, recommended) =>
    labels
      .map(
        (l, i) => `[${i + 1}] ${l}${l === recommended ? " (recommended)" : ""}`,
      )
      .join("  "),
  answered: (by, said) => `→ ${short(said)} · ${called(by)}`,
  unanswered: (why) =>
    why === "relayed"
      ? "No longer asked here."
      : `No longer asked: the task ${why === "done" ? "is done" : why === "failed" ? "failed" : "was stopped"}.`,
  late: (end) =>
    end.why === "answered"
      ? `Already answered by ${called(end.by)}: ${short(end.text)}`
      : end.why === "relayed"
        ? "This is no longer asked here."
        : `This question is closed: the task ${end.why === "done" ? "is done" : end.why === "failed" ? "failed" : "was stopped"}.`,
  listAsked: (q) => `asked people (${q.id}): ${short(q.text)}`,
  listTold: (by, said, question) =>
    `${question === undefined ? "told" : "answered"} by ${called(by)}: ${short(said)}`,
};

const called = (by: Teller) => oneLine(by.name ?? by.id);
/** On one line, and not long. */
const short = (text: string, max = 120) => {
  const t = oneLine(text);
  return t.length > max ? `${t.slice(0, max)}…` : t;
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
  /**
   * Release it (its run, its runtime session). `forget`: its task is over, so
   * no turn of it may come again, not when the task is reopened either
   * (`Run.close`); without it, it goes on at the next start.
   */
  close(options?: { forget?: boolean }): Promise<void>;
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
  /** What `Task.mount` is called in the lead's task list. Default: the id. */
  mountName?: (mount: string) => string;
  /** How much goes with a brief or an instruction as written. Default: runDefaults.quote. */
  quote?: { max?: number; maxChars?: number };
  /**
   * How people are asked what a worker asks (the kit: `questionAsks`), while
   * the crew is started. Without it, and where a task has no origin with
   * people in it, a question is the lead's to answer.
   */
  questions?: AskPeople;
}

/** `Crew.send`. */
export interface SendOptions {
  /**
   * Who says it: someone other than the lead (a person from a UI). The crew
   * writes it then, in their name and their words, and the worker acts on it
   * as on the lead's. The lead is not woken; its task list shows it.
   */
  by?: string;
  /** As at `create`. */
  quote?: Quote;
  /**
   * The questions people were asked (`Task.asked`, by id) that this answers.
   * Their asks are closed then. Without it, it answers none of them, and they
   * stay open. One that was answered or is over already: nothing is written,
   * and the result is `held`, with the entry that ended it. No such question:
   * it throws.
   */
  answers?: string | readonly string[];
  /**
   * The last entry (seq) of the task's stream the writer knows of. When the
   * worker asked, finished or failed, or someone told or stopped it, after
   * that, nothing is written: `held`, with what is newer. Default for the
   * lead: what it has read, against messages alone. For anyone else: none, it
   * is always written, as nothing in the record says what they have seen.
   */
  basis?: number;
  /**
   * The lead's run that says it; absent: its main one. What another of its
   * runs than the task's says is always written, as anyone else's is, and
   * moves nothing of what that one has read.
   */
  run?: string;
}

export type CrewEvent =
  | { kind: "task"; task: Task }
  | { kind: "error"; task?: string; error: string };

export interface Crew {
  /** Resume unfinished tasks from the record. */
  start(): Promise<void>;
  /** Stop every worker (tasks stay as they are, for the next start). */
  close(): Promise<void>;
  /**
   * Start a task. `quote`: entries of a stream the lead is in, given to the
   * worker as written after the brief, with their files (the newest within
   * runDefaults.quote); throws when one is not there.
   */
  create(input: {
    title: string;
    brief: string;
    profile?: string;
    origin?: string;
    quote?: Quote;
    /** What it is filed under (`Task.mount`). */
    mount?: string;
    /** The lead's run that starts it (`Task.run`); absent: its main one. */
    run?: string;
  }): Promise<Task>;
  /**
   * A message to the worker, from the lead or from `by`; to a finished task,
   * it reopens it. It answers a question people were asked only when it says
   * so (`answers`). `held`: nothing was written, and `entries` says what is
   * newer, or what ended the question it answers.
   */
  send(
    task: string,
    text: string,
    options?: SendOptions | Quote,
  ): Promise<AppendResult>;
  /**
   * Stop a task; `by`: who stopped it (a person from a UI). By anyone but the
   * lead, the crew writes it, and the lead is told as it is of a failure.
   * Without `by` it names nobody: the host did it. False: the task was over
   * already, or ended before this was written; nothing was written then.
   * `run`: which of the lead's runs, with `by` the lead (absent: its main
   * one); the run whose task it is, is told of another's stop.
   */
  stop(
    task: string,
    reason?: string,
    options?: { by?: string; run?: string },
  ): Promise<boolean>;
  /** What happened in a task, oldest first: for a UI (metadata and text, no tool calls). */
  timeline(
    task: string,
    options?: { before?: number; limit?: number },
  ): Promise<TimelineItem[]>;
  /** Unfinished tasks; `all`: finished ones too. Oldest first. */
  list(options?: { all?: boolean }): Promise<Task[]>;
  get(task: string): Promise<Task | null>;
  /**
   * `task_start`, `task_send`, `task_stop`, `task_list`, scope = the lead's
   * run. `task_start` and `task_send` take `from`, seqs in the turn's stream
   * to quote; without it, what people said there in this turn (`read`) and
   * the task has not been given yet.
   */
  leadTools(): Tool<LeadScope>[];
  /** `task_report`, scope = a worker's run. */
  workerTools(): Tool<InboxScope>[];
  /** The open tasks of the lead's main run, or of `run`, one line each (turn, live). */
  leadSource(run?: string): ContextSource;
  /** For a worker: its task and how to report (stable). */
  workerSource(): ContextSource;
  /** The lead's run a task's stream is for; null: its main one; undefined: not a task of this crew. Known from `start` on. */
  runOf(stream: Stream): string | null | undefined;
  on(listener: (e: CrewEvent) => void): () => void;
}

/**
 * One thing that happened in a task, as a UI shows it. `brief`: what the
 * task was started with; `instruction`: what the lead, or someone else, told
 * the worker later; `answer`: an answer to a question people were asked,
 * by one of them or by whoever `send` it as one; `progress` … `failed`: the worker's reports (and the crew's failures);
 * `waiting` / `resumed`: on an answer asked for it elsewhere; `stopped`;
 * `restarted`: picked up after a restart, or by the next worker when the
 * last one was released with the reopening message read.
 */
export interface TimelineItem {
  seq: number;
  at: string;
  kind:
    | "brief"
    | "instruction"
    | "answer"
    | "progress"
    | "question"
    | "done"
    | "failed"
    | "waiting"
    | "resumed"
    | "stopped"
    | "restarted"
    | "reopened";
  /** Someone else's than the lead's, and an answer: their words alone, as written. */
  text: string;
  /** Who: the lead, the worker, the crew, or whoever said it or stopped it (the crew when nobody was named). */
  by: string;
  /** A question's options. */
  options?: string[];
  /** A brief or an instruction: the entries quoted with it as written (in the lead's, `text` has them after its own words). An answer: where it was given. */
  quoted?: Quote;
}

const REPORTS: readonly Report[] = ["progress", "question", "done", "failed"];
const FINISHED = new Set<TaskStatus>(["done", "failed", "cancelled"]);
/** What `data.task` says in an entry that ends a round, and how its key begins. */
const ENDS: ReadonlySet<string | undefined> = FINISHED;
const END = "end:";
/** Of what others told a worker, how much the lead's task list shows. */
const LISTED = 3;

/** `answers` naming a question that people were not asked. */
class QuestionError extends InboxError {
  constructor(id: string, task: string) {
    super("invalid", `no question ${id} in ${task}`);
  }
}
/** A quote naming entries that are not there (or not the lead's to quote). */
class QuoteError extends Error {}

/** The entries an entry of the lead's quoted, from its data (`data.quoted`). */
function quotedOf(
  data: Record<string, unknown> | undefined,
): Quote | undefined {
  const q = data?.quoted as { stream?: unknown; seqs?: unknown } | undefined;
  return typeof q?.stream === "string" && Array.isArray(q.seqs)
    ? {
        stream: q.stream,
        seqs: q.seqs.filter((n): n is number => typeof n === "number"),
      }
    : undefined;
}
const reportOf = (e: { data?: Record<string, unknown> }) => {
  const r = e.data?.task;
  return typeof r === "string" ? r : undefined;
};

/** What the crew wrote for someone other than the lead: whose, and their words. */
interface SaidData {
  by: Teller;
  text: string;
  /** The ids of the questions it answers. */
  answers: readonly string[];
}
function saidOf(e: { data?: Record<string, unknown> }): SaidData | undefined {
  const { by, name, said } = e.data ?? {};
  if (typeof by !== "string" || typeof said !== "string") return undefined;
  return {
    by: { id: by, ...(typeof name === "string" ? { name } : {}) },
    text: said,
    answers: answersOf(e),
  };
}
/** The ids of the questions a message answers, the lead's own too. */
const answersOf = (e: { data?: Record<string, unknown> }) =>
  Array.isArray(e.data?.answers) ? (e.data.answers as string[]) : [];

/** A question's own data, when it has more than its text. */
type QuestionData = Pick<
  TaskQuestion,
  "since" | "text" | "options" | "recommended" | "freeText"
>;
const questionOf = (e: { data?: Record<string, unknown> }) =>
  e.data?.question as QuestionData | undefined;

/**
 * What an entry in a task's stream is news of to the lead: a report
 * (`question`: one that is the lead's to answer), `cancelled` (someone else
 * stopped it), `asked` (a question people were asked), `answered` (by one of
 * them), `instruction` (someone else told the worker something).
 */
export type TaskNews =
  | Report
  | "cancelled"
  | "asked"
  | "answered"
  | "instruction";

/** What an entry of a task's stream is news of, by its data; undefined: none. */
export function taskNews(
  data: Record<string, unknown> | undefined,
): TaskNews | undefined {
  const e = { data: data ?? {} };
  const r = reportOf(e);
  if (r === "question") return waitOf(e) === undefined ? r : "asked";
  if (r === "cancelled" || (REPORTS as readonly unknown[]).includes(r))
    return r as TaskNews;
  const said = saidOf(e);
  return said && (said.answers.length > 0 ? "answered" : "instruction");
}

/** A task's news in `on` wakes the lead now; else as `base`. Default `on`: runDefaults.taskClassify.on. */
export function taskClassify(
  base: (item: InboxItem) => WakeClass = defaultWakePolicy.classify,
  on: readonly TaskNews[] = runDefaults.taskClassify.on,
): (item: InboxItem) => WakeClass {
  const wakes = new Set<string>(on);
  return (item) => {
    if (item.kind === TASK_KIND && item.unread > 0 && item.latest) {
      const news = taskNews(item.latest.data);
      if (news !== undefined && wakes.has(news)) return "person";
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
/**
 * Data for an entry that stops the task (a person refused and stopped it from
 * an ask elsewhere); `by` names who. Write it with `taskEndKey` as its key.
 */
export const taskStopped = (by?: string) => ({
  task: "cancelled",
  ...(by ? { by } : {}),
});

/** The seq a task's round began at (its brief, or what reopened it), as of `upTo`. */
async function roundOf(
  inbox: Inbox,
  task: string,
  upTo: number,
): Promise<number> {
  let began: number | undefined;
  for (let before = upTo + 1; before > 1; ) {
    const page = await inbox.history(task, { before, limit: 200 });
    for (const e of [...page].reverse()) {
      const r = reportOf(e);
      // Reopened twice at once, it is one round: from the first.
      if (r === "reopened") began = e.seq;
      // By its key as well: a wiped entry no longer says what it was.
      else if (began !== undefined && (ENDS.has(r) || e.key?.startsWith(END)))
        return began;
    }
    before = page[0]?.seq ?? 1;
  }
  return began ?? 1;
}

/**
 * The key of the entry that ends the task's present round (the last one, when
 * it is over). Whoever ends a task by writing in its stream (`taskStopped`)
 * gives the entry this key, read when it decides to: one that comes after
 * another end of the round is then a `conflict`, and one meant for an earlier
 * round does not end a later one.
 */
export async function taskEndKey(inbox: Inbox, task: string): Promise<string> {
  const st = await inbox.stream(task);
  return `${END}${await roundOf(inbox, task, st?.seq ?? 0)}`;
}

const waitOf = (e: { data?: Record<string, unknown> }) =>
  (e.data?.task_waiting as { id?: string } | undefined)?.id;
const resumeOf = (e: { data?: Record<string, unknown> }) =>
  (e.data?.task_resumed as { id?: string } | undefined)?.id;

/** A question people were asked, and what became of it. */
interface Asked extends QuestionData {
  id: string;
  /** Settled, by the entry `seq`: answered, or over with its round, or handed to the lead. */
  end?: { seq: number } & (
    | (Extract<QuestionEnd, { why: "answered" }> & {
        /** By a reply to the ask: its seq in the origin. */
        reply?: number;
      })
    | Exclude<QuestionEnd, { why: "answered" }>
  );
}

/**
 * By the task stream's entries (oldest first): what the worker still waits
 * on, and the questions people were asked. A question is over with the round
 * it was asked in; what others asked for the worker is over when they say so.
 */
function waits(entries: readonly ViewEntry[]) {
  const open = new Set<string>();
  const questions = new Map<string, Asked>();
  let over: { why: "done" | "failed" | "cancelled"; seq: number } | undefined;
  for (const e of entries) {
    const r = reportOf(e);
    const w = waitOf(e);
    const q = r === "question" ? questionOf(e) : undefined;
    if (w && q) {
      // One that was on its way when its round ended.
      questions.set(w, { ...q, id: w, ...(over ? { end: over } : {}) });
      if (!over) open.add(w);
    } else if (w) open.add(w);
    const s = resumeOf(e);
    if (s) {
      open.delete(s);
      const a = questions.get(s);
      if (a && !a.end) {
        const { by, name, said, reply } = e.data ?? {};
        a.end =
          r === "question"
            ? { why: "relayed", seq: e.seq }
            : {
                why: "answered",
                seq: e.seq,
                by: {
                  id: typeof by === "string" ? by : e.author.id,
                  ...(typeof name === "string" ? { name } : {}),
                },
                text: typeof said === "string" ? said : e.text,
                ...(typeof reply === "number" ? { reply } : {}),
              };
      }
    }
    if (r === "reopened") over = undefined;
    else if (ENDS.has(r)) {
      over ??= { why: r as "done" | "failed" | "cancelled", seq: e.seq };
      for (const a of questions.values())
        if (!a.end) {
          a.end = over;
          open.delete(a.id);
        }
    }
  }
  return { open, questions };
}

export function createCrew(options: CrewOptions): Crew {
  const { inbox, lead } = options;
  const max = options.max ?? runDefaults.crew.max;
  const names = crewToolNames(options.prefix);
  const text: CrewText = { ...defaultCrewText, ...options.text };
  const quoteMax = options.quote?.max ?? runDefaults.quote.max;
  const quoteChars = options.quote?.maxChars ?? runDefaults.quote.maxChars;

  /** The entries `seqs` of `stream`, oldest first: one read for a short span, else one per seq. */
  async function entriesAt(stream: string, seqs: readonly number[]) {
    const lo = seqs[0] as number;
    const hi = seqs.at(-1) as number;
    const want = new Set(seqs);
    const got =
      hi - lo < 200
        ? await inbox.history(stream, { after: lo - 1, limit: hi - lo + 1 })
        : (
            await Promise.all(
              seqs.map((n) =>
                inbox.history(stream, { after: n - 1, limit: 1 }),
              ),
            )
          ).flat();
    return got.filter((e) => want.has(e.seq));
  }

  /** A quote resolved: the text after the brief, the files, the seqs kept. Null for none. */
  async function quoting(q: Quote | undefined) {
    if (!q) return null;
    const seqs = [...new Set(q.seqs)].sort((a, b) => a - b);
    if (seqs.length === 0) return null;
    const st = await inbox.stream(q.stream);
    if (!st) throw new QuoteError(`no stream ${q.stream}`);
    if (!st.members.some((m) => m.id === lead))
      throw new QuoteError(`the lead is not in ${q.stream}`);
    for (const n of seqs)
      if (!Number.isInteger(n) || n < 1 || n > st.seq)
        throw new QuoteError(`no entry #${n} in ${q.stream}`);
    const found = new Map(
      (await entriesAt(q.stream, seqs)).map((e) => [e.seq, e]),
    );
    const said: ViewEntry[] = [];
    for (const n of seqs) {
      const e = found.get(n);
      if (!e || (e.kind !== "message" && e.kind !== "event") || e.retracted)
        throw new QuoteError(`#${n} in ${q.stream} is not a message or event`);
      said.push(e);
    }
    const kept: ViewEntry[] = [];
    let chars = 0;
    for (let i = said.length - 1; i >= 0 && kept.length < quoteMax; i--) {
      const e = said[i] as ViewEntry;
      if (kept.length > 0 && chars + e.text.length > quoteChars) break;
      kept.unshift(
        e.text.length > quoteChars
          ? { ...e, text: `${e.text.slice(0, quoteChars)}…` }
          : e,
      );
      chars += Math.min(e.text.length, quoteChars);
    }
    const left = said.length - kept.length;
    return {
      text: text.quoted(q.stream, kept, left),
      attachments: kept.flatMap((e): Attachment[] => e.attachments ?? []),
      data: { stream: q.stream, seqs: kept.map((e) => e.seq) },
      left,
    };
  }

  /** What people said in the turn's stream in this turn (its `read`), less what `task` was already given from there. */
  async function heardIn(scope: LeadScope, task?: string): Promise<number[]> {
    const stream = scope.stream;
    if (stream === undefined) return [];
    const spans = (scope.read ?? []).filter((r) => r.stream === stream);
    if (spans.length === 0) return [];
    const given = new Set<number>();
    if (task !== undefined) {
      const st = await inbox.stream(task);
      if (st)
        for (const e of await inbox.history(task, {
          before: st.seq + 1,
          limit: 200,
        })) {
          const q = quotedOf(e.data);
          if (q?.stream === stream) for (const n of q.seqs) given.add(n);
        }
    }
    const out: number[] = [];
    for (const sp of spans)
      for (const e of await inbox.history(stream, {
        after: sp.from - 1,
        limit: sp.to - sp.from + 1,
      }))
        if (
          e.seq <= sp.to &&
          e.kind === "message" &&
          e.author.kind === "person" &&
          !e.retracted &&
          !given.has(e.seq)
        )
          out.push(e.seq);
    return out;
  }
  let n = 0;
  const newId =
    options.id ??
    (() => `${Date.now().toString(36)}${(++n).toString(36)}`.slice(-12));
  let asking = 0;
  const newQuestion = () =>
    `q-${Date.now().toString(36)}${(++asking).toString(36)}`;
  const workerOf =
    options.worker ??
    ((task: string): Member => ({ id: `worker:${task}`, kind: "agent" }));
  const listeners = new Set<(e: CrewEvent) => void>();
  const live = new Map<string, WorkerHandle>();
  const queue: string[] = [];
  /** Workers on their way out, and in: one at a time on a task. */
  const retiring = new Set<string>();
  const launching = new Set<string>();
  const halting = new Map<
    string,
    { worker: WorkerHandle | undefined; over: Promise<void> }
  >();
  let closed = false;
  /** The run of each task another than the main one started. */
  const runs = new Map<string, string>();
  const isTask = (st: Stream) =>
    st.kind === TASK_KIND && st.members.some((m) => m.id === lead);
  /** What an entry of the lead's says of the run that wrote it. */
  const byRun = (run: string | undefined) => (run === undefined ? {} : { run });

  const emit = (e: CrewEvent) => {
    for (const l of listeners) l(e);
  };
  const report = (task: string | undefined, e: unknown) =>
    emit({
      kind: "error",
      ...(task === undefined ? {} : { task }),
      error: e instanceof Error ? e.message : String(e),
    });

  /** What a worker acts on: the lead's messages, and what others told it. */
  const instructs = (e: ViewEntry) =>
    e.kind === "message" && (e.author.id === lead || saidOf(e) !== undefined);
  /** A report's own words. */
  const wordsOf = (e: ViewEntry) => questionOf(e)?.text ?? e.text;

  /** By a task stream's entries (oldest first), where the last thing said of it leaves it. */
  function standing(entries: readonly ViewEntry[]) {
    let status: TaskStatus | undefined;
    let last: string | undefined;
    let spoken = false;
    for (const e of [...entries].reverse()) {
      const r = reportOf(e);
      if (r === undefined) {
        if (e.author.id === lead && e.kind === "message") spoken = true;
        continue;
      }
      const ends = ENDS.has(r);
      // A report that was on its way when the round ended does not undo its end.
      if (status === undefined || (ends && e.key?.startsWith(END))) {
        status = ends
          ? (r as TaskStatus)
          : r === "question" && waitOf(e) === undefined && !spoken
            ? "question"
            : "running";
        last = r === "reopened" ? undefined : wordsOf(e);
      }
      if (ends || r === "reopened") break;
    }
    return { status: status ?? "running", last };
  }

  async function load(st: StreamState): Promise<Task | null> {
    if (!isTask(st)) return null;
    const worker =
      st.members.find((m) => m.id !== lead && m.kind !== "system")?.id ?? "";
    const entries = await inbox.history(st.id, {
      before: st.seq + 1,
      limit: 200,
    });
    const first = (await inbox.history(st.id, { limit: 1 }))[0];
    let { status, last } = standing(entries);
    const { open, questions } = waits(entries);
    if (status === "running" && open.size > 0) status = "waiting";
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
    const mount = first?.data?.mount;
    if (typeof mount === "string") task.mount = mount;
    const run = first?.data?.run;
    if (typeof run === "string") {
      task.run = run;
      runs.set(st.id, run);
    }
    const asked = [...questions.values()].filter((q) => !q.end);
    if (asked.length) task.asked = asked.map(({ id, text }) => ({ id, text }));
    const told: Told[] = [];
    for (const e of [...entries].reverse()) {
      if (e.author.id === lead && e.kind === "message") break;
      const said = saidOf(e);
      if (!said || e.kind !== "message") continue;
      const question = said.answers.length
        ? said.answers.map((x) => questions.get(x)?.text ?? "").join(" / ")
        : undefined;
      told.unshift({
        seq: e.seq,
        by: said.by,
        text: said.text,
        ...(question === undefined ? {} : { question }),
      });
    }
    if (told.length) task.told = told;
    return task;
  }

  /** The questions of a task that people were asked, by id, by all of its record: an answer may take long. */
  async function questionsIn(t: Task): Promise<Map<string, Asked>> {
    const all: ViewEntry[] = [];
    for (;;) {
      const page = await inbox.history(t.id, {
        after: all.at(-1)?.seq ?? 0,
        limit: 200,
      });
      all.push(...page);
      if (page.length < 200) return waits(all).questions;
    }
  }
  const questionFor = (t: Task, a: Asked): TaskQuestion => ({
    id: a.id,
    task: t.id,
    title: t.title,
    heading: text.asking({ ref: t.ref, title: t.title }),
    worker: t.worker,
    origin: t.origin ?? "",
    since: a.since,
    text: a.text,
    options: a.options,
    ...(a.recommended === undefined ? {} : { recommended: a.recommended }),
    freeText: a.freeText,
  });
  const answerKey = (question: string) => `answer:${question}`;

  /** Someone by id, with the name the task's origin has for them. */
  async function teller(t: Task, id: string): Promise<Teller> {
    const st = t.origin === undefined ? null : await inbox.stream(t.origin);
    const name = st?.members.find((m) => m.id === id)?.name;
    return { id, ...(name === undefined ? {} : { name }) };
  }

  /** Write a person's answer to a question that is still open; the first one written counts. */
  async function takeAnswer(
    t: Task,
    a: Asked,
    given: TaskAnswer,
  ): Promise<boolean> {
    const { by, from } = given;
    try {
      const r = await inbox.append(
        t.id,
        {
          author: CREW.id,
          // It is the worker's to act on, and nobody else's.
          mentions: [t.worker],
          key: answerKey(a.id),
          body: {
            text: text.answer(by, given.text, a.text),
            ...(given.attachments?.length
              ? { attachments: [...given.attachments] }
              : {}),
            data: {
              by: by.id,
              ...(by.name === undefined ? {} : { name: by.name }),
              said: given.text,
              answers: [a.id],
              ...(from ? { reply: from.seq } : {}),
              ...(from
                ? { quoted: { stream: from.stream, seqs: [from.seq] } }
                : {}),
              ...taskResumed(a.id),
            },
          },
        },
        { basis: null },
      );
      return r.status !== "held";
    } catch (e) {
      if (e instanceof InboxError && e.code === "conflict") return false;
      throw e;
    }
  }

  /** Nothing was written: the question it was to answer ended first, by the entry `seq`, which the lead has now seen. */
  async function ended(
    id: string,
    seq: number,
    own: boolean,
  ): Promise<AppendResult> {
    if (own) await inbox.seen(lead, id, seq);
    return {
      status: "held",
      entries: await inbox.history(id, { after: seq - 1, limit: 1 }),
    };
  }

  /** People cannot be asked: the question is the lead's after all. */
  async function relay(t: Task, a: Asked) {
    const { text: said, options: labels, recommended, freeText } = a;
    const question = {
      text: said,
      options: labels,
      ...(recommended === undefined ? {} : { recommended }),
      freeText,
    };
    try {
      await inbox.append(
        t.id,
        {
          author: t.worker,
          kind: "event",
          key: answerKey(a.id),
          body: {
            text: asText(a),
            data: { task: "question", question, ...taskResumed(a.id) },
          },
        },
        { basis: null },
      );
    } catch (e) {
      // Answered meanwhile.
      if (!(e instanceof InboxError && e.code === "conflict")) throw e;
    }
    await changed(t.id);
  }
  /** A question as an entry says it: its words, then its options. */
  const asText = (q: Pick<TaskQuestion, "text" | "options" | "recommended">) =>
    q.options.length > 0
      ? `${q.text}\n${text.options(q.options, q.recommended)}`
      : q.text;

  /**
   * Follows the record while the crew is started, so that each step is taken
   * once it is due, also when the process that made it due is gone: a
   * question is asked, what answers it goes to the worker, and an ask whose
   * question is over is closed.
   */
  let following: { ready: Promise<void>; close(): void } | null = null;
  let unheard: (() => void) | null = null;
  async function follow(people: AskPeople, e: Entry) {
    const asks = reportOf(e.body) === "question" ? waitOf(e.body) : undefined;
    if (asks || resumeOf(e.body) || ENDS.has(reportOf(e.body))) {
      const t = await get(e.stream);
      if (!t) return;
      const questions = await questionsIn(t);
      if (asks) {
        const a = questions.get(asks);
        if (a && !a.end && !(await people.ask(questionFor(t, a))))
          await relay(t, a);
        return;
      }
      for (const a of questions.values()) {
        const { end } = a;
        if (end?.seq !== e.seq) continue;
        await people.close(questionFor(t, a), {
          done: end.why === "answered" ? "answered" : "closed",
          line: endLine(end),
          ...(end.why === "answered" && end.reply === undefined
            ? { elsewhere: end.by.id }
            : {}),
        });
      }
    } else if (e.kind === "message" && e.replyTo !== undefined) {
      const got = await people.read(e);
      const t = got && (await get(got.task));
      if (!got || !t) return;
      let a = (await questionsIn(t)).get(got.question);
      if (a && !a.end && got.answer) {
        if (await takeAnswer(t, a, got.answer)) await changed(t.id);
        // Which one counted is what the record says now.
        a = (await questionsIn(t)).get(got.question);
      }
      const end = a?.end;
      if (!a || !end || (end.why === "answered" && end.reply === e.seq)) return;
      await people.say(questionFor(t, a), text.late(end), {
        key: `late:${e.seq}`,
        to: { seq: e.seq, author: e.author.id },
      });
    }
  }
  const endLine = (end: QuestionEnd) =>
    end.why === "answered"
      ? text.answered(end.by, end.text)
      : text.unanswered(end.why);

  /** A chat that could not be shown how a question ended is told. */
  async function showEnd(people: AskPeople, d: Delivery) {
    const got = await people.unshown(d);
    const t = got && (await get(got.task));
    const a = t && (await questionsIn(t)).get(got.question);
    if (!t || !a?.end) return;
    const { bridge, chat, thread } = d;
    await people.say(questionFor(t, a), endLine(a.end), {
      key: `unshown:${bridge}:${chat}`,
      only: { bridge, chat, ...(thread === undefined ? {} : { thread }) },
    });
  }

  async function get(id: string) {
    const st = await inbox.stream(id);
    return st ? load(st) : null;
  }

  /** A task, and how far its record went then: what is decided on it is about the round it was in there. */
  async function look(id: string) {
    const st = await inbox.stream(id);
    const task = st && (await load(st));
    return task ? { task, upTo: st.seq } : null;
  }

  /**
   * End the round a task was in at `upTo`. `added`: this did it; `same`: this
   * very end was written before; `over`: it had ended otherwise, by `entry`,
   * and nothing was written.
   */
  async function end(
    id: string,
    upTo: number,
    author: string,
    text: string,
    data: Record<string, unknown>,
  ): Promise<{ how: "added" | "same" | "over"; entry: Entry }> {
    const key = `${END}${await roundOf(inbox, id, upTo)}`;
    try {
      const r = await inbox.append(
        id,
        { author, kind: "event", body: { text, data }, key },
        { basis: null },
      );
      if (r.status === "held") throw new Error("an event was held");
      return { how: r.status === "added" ? "added" : "same", entry: r.entry };
    } catch (e) {
      if (e instanceof InboxError && e.code === "conflict" && e.entry)
        return { how: "over", entry: e.entry };
      throw e;
    }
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
    const at = await look(id);
    if (!at || FINISHED.has(at.task.status)) return;
    // Still there from before it was reopened: `retire` queues it again.
    if (live.has(id) || retiring.has(id) || launching.has(id)) return;
    launching.add(id);
    try {
      await begin(id, at, resumed);
    } finally {
      launching.delete(id);
    }
    // It failed to start, and was stopped and reopened meanwhile: a new round.
    if (!live.has(id)) await requeue(id);
  }

  async function begin(
    id: string,
    at: { task: Task; upTo: number },
    resumed: boolean,
  ) {
    const { task } = at;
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
    const { open: asks, questions } = waits(
      st ? await inbox.history(id, { before: st.seq + 1, limit: 200 }) : [],
    );
    /** Those among `asks` that are its own questions: over with their round. */
    const own = new Set([...questions.keys()].filter((q) => asks.has(q)));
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
      const rep = reportOf(body);
      if (rep === "reopened" || ENDS.has(rep)) {
        for (const q of own) asks.delete(q);
        own.clear();
      }
      if (pending || settled) {
        // A question that was on its way when the round ended.
        if (rep === "question" && FINISHED.has(pendingStatus)) return;
        if (pending) asks.add(pending);
        if (pending && rep === "question") own.add(pending);
        if (settled) asks.delete(settled);
        if (asks.size > 0) pendingStatus = "waiting";
        else if (pendingStatus === "waiting") pendingStatus = "running";
        void changed(id);
        // Handed to the lead after all, it is a question like any.
        if (rep !== "question" || pending) return;
      }
      if (rep === "reopened")
        pendingStatus = asks.size > 0 ? "waiting" : "running";
      // Over until it is reopened, whatever was still on its way.
      if (rep === "reopened" || FINISHED.has(pendingStatus)) return;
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
      if (
        !started &&
        e.kind === "recovered" &&
        (e.action === "resend" || e.action === "restored")
      )
        recovering = true;
      if (e.kind !== "turn_ended" || e.next) return;
      void (async () => {
        const now = await look(id);
        // One being stopped is released by that; what it still says is not about the round now.
        if (!now || live.get(id) !== handle) return;
        if (halting.get(id)?.worker === handle) return;
        const t = now.task;
        if (FINISHED.has(t.status)) return retire(id, handle);
        if (
          t.status === "running" &&
          (e.end.turn.reason === "follow_up" || e.end.outcome !== "completed")
        ) {
          await failRound(
            id,
            now.upTo,
            e.end.outcome === "completed"
              ? "the worker stopped without a report"
              : `the worker's turn ${e.end.outcome}${e.end.reason ? `: ${e.end.reason}` : ""}`,
            { reason: e.end.outcome === "completed" ? "no_report" : "turn" },
          );
          // Ended by someone else meanwhile, and perhaps reopened: then it goes on.
          const after = await get(id);
          if (!after || FINISHED.has(after.status)) await retire(id, handle);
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
    const handle: WorkerHandle = {
      stop: async () => (await pending).stop(),
      close: async (o) => {
        off();
        await (await pending).close(o);
      },
    };
    live.set(id, handle);
    try {
      await pending;
    } catch (e) {
      off();
      live.delete(id);
      await failRound(id, at.upTo, `could not start: ${e}`, {
        reason: "spawn",
      });
      await changed(id);
      return;
    }
    started = true;
    // Stopped between the look and here, when nobody could stop its worker yet.
    if ((await get(id))?.status === "cancelled") return halt(id);
    // One that waits is told when what it waits on is over.
    if (resumed && !recovering && own.size === 0) {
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

  /** Stop a task's live worker, after the record says it is stopped: once per worker, for all who ask meanwhile. */
  function halt(id: string): Promise<void> {
    const worker = live.get(id);
    const now = halting.get(id);
    // Another one's may still be under way: it waits for the reopened task's to start.
    if (now && now.worker === worker) return now.over;
    const mine = {
      worker,
      over: release(id, worker).finally(() => {
        if (halting.get(id) === mine) halting.delete(id);
      }),
    };
    halting.set(id, mine);
    return mine.over;
  }
  async function release(id: string, w: WorkerHandle | undefined) {
    const qi = queue.indexOf(id);
    if (qi >= 0) queue.splice(qi, 1);
    if (w) {
      await w.stop().catch((e) => report(id, e));
      await retire(id, w);
    } else await changed(id);
  }

  /** Release this worker of a task, unless it is no longer the one there. */
  async function retire(id: string, w: WorkerHandle) {
    if (retiring.has(id) || live.get(id) !== w) return;
    retiring.add(id);
    try {
      live.delete(id);
      await w.close({ forget: true }).catch((e) => report(id, e));
      await handOn(id).catch((e) => report(id, e));
    } finally {
      retiring.delete(id);
    }
    await requeue(id).catch((e) => report(id, e));
    await changed(id);
    await fill();
  }

  /** Queue a task that was reopened while nobody could be started on it. */
  async function requeue(id: string) {
    const t = await get(id);
    if (!t || FINISHED.has(t.status) || closed) return;
    if (!live.has(id) && !queue.includes(id)) queue.push(id);
  }

  /**
   * What was said to it since a task was reopened, as far as the worker released
   * just now had taken it: that went with its turn, so the next one is given
   * it again.
   */
  async function handOn(id: string) {
    const at = await look(id);
    if (!at || FINISHED.has(at.task.status)) return;
    const { seen } = await inbox.cursor(at.task.worker, id);
    const began = await roundOf(inbox, id, at.upTo);
    const taken = (
      await inbox.history(id, { after: began - 1, limit: 200 })
    ).filter((e) => e.seq <= seen && instructs(e));
    if (taken.length === 0) return;
    const attachments = taken.flatMap((e) => e.attachments ?? []);
    await inbox.append(
      id,
      {
        author: CREW.id,
        body: {
          text: `${text.reopened}\n\n${text.quoted(id, taken, 0)}`,
          ...(attachments.length ? { attachments } : {}),
        },
      },
      { basis: null },
    );
  }

  /** The crew fails a round, unless it ended otherwise. */
  const failRound = (
    id: string,
    upTo: number,
    text: string,
    extra: Record<string, unknown>,
  ) => end(id, upTo, CREW.id, text, { task: "failed", ...extra });

  /** Whether a task is there for the run whose turn it is. */
  const hasTask = (t: Task, scope: LeadScope) =>
    scope.run === undefined || t.run === scope.run;
  const taskFor = async (task: string, scope: LeadScope) => {
    const t = await get(taskId(task));
    return t && hasTask(t, scope) ? t : null;
  };

  const leadOnly = (scope: InboxScope) =>
    scope.reader === lead
      ? null
      : fail("denied", "only the lead agent manages tasks");

  /** For a worker whose report came after its round ended: how it did, and that nothing was sent. */
  const overFor = (
    task: string,
    how: string | undefined,
    said: string | undefined,
  ) =>
    fail(
      "conflict",
      how === "cancelled"
        ? `${task} was stopped; this report was not sent${said ? ` (${oneLine(said)})` : ""}`
        : `${task} is ${how}; this report was not sent`,
    );

  const taskId = (target: string) =>
    target.startsWith("inbox:stream/")
      ? target.slice("inbox:stream/".length)
      : target;

  /** `whole`: in a list of every run's, which says whose. */
  const line = (t: Task, now: string, whole = false) => {
    const age = duration(Date.parse(now) - Date.parse(t.startedAt));
    const asked = t.asked ?? [];
    const told = t.told ?? [];
    const parts: string[] = [];
    // A question people were asked is said as that.
    if (t.last && !asked.some((q) => q.text === t.last))
      parts.push(
        `${t.status === "question" ? "asks" : "last"}: ${short(t.last)}`,
      );
    for (const q of asked) parts.push(text.listAsked(q));
    if (told.length > LISTED) parts.push(`… ${told.length - LISTED} more`);
    for (const x of told.slice(-LISTED))
      parts.push(text.listTold(x.by, x.text, x.question));
    const mount =
      t.mount === undefined
        ? ""
        : ` (${oneLine(options.mountName?.(t.mount) ?? t.mount)})`;
    const run = whole && t.run !== undefined ? ` {${oneLine(t.run)}}` : "";
    return `${t.ref} [${t.status}, ${age}]${mount}${run} ${oneLine(t.title)}${parts.map((p) => ` · ${p}`).join("")}`;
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
      const people = options.questions;
      if (people) {
        following ??= inbox.consume(`crew/${lead}`, (e) => follow(people, e), {
          onError: (err, e, skipped) => {
            report(e.stream, err);
            if (!skipped) return;
            // Asking failed for good: it does not wait for nobody.
            void (async () => {
              const id =
                reportOf(e.body) === "question" ? waitOf(e.body) : undefined;
              const t = id === undefined ? null : await get(e.stream);
              const a = t && (await questionsIn(t)).get(id as string);
              if (t && a && !a.end) await relay(t, a);
            })().catch((x) => report(e.stream, x));
          },
        });
        unheard ??= inbox.on((ev) => {
          if (ev.kind === "sync_failed")
            void showEnd(people, ev.delivery).catch((x) =>
              report(ev.delivery.stream, x),
            );
        });
        // What was answered while nobody was here is there before its worker is.
        await following.ready;
      } else
        for (const t of open)
          for (const a of t.asked ? (await questionsIn(t)).values() : [])
            if (!a.end) await relay(t, a);
      for (const t of open)
        if (!queue.includes(t.id)) {
          queue.push(t.id);
          resuming.add(t.id);
        }
      await fill();
    },

    async close() {
      closed = true;
      following?.close();
      following = null;
      unheard?.();
      unheard = null;
      queue.length = 0;
      for (const [id, w] of [...live]) {
        live.delete(id);
        await w.close().catch((e) => report(id, e));
      }
    },

    async create({ title, brief, profile: asked, origin, quote, mount, run }) {
      const profile = asked ?? options.choose?.({ title, brief });
      if (
        profile !== undefined &&
        options.profiles &&
        !Object.hasOwn(options.profiles, profile)
      )
        throw new Error(`no profile ${profile}`);
      const q = await quoting(quote);
      const id = `task-${newId()}`;
      const worker = workerOf(id);
      if (run !== undefined) runs.set(id, run);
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
            text: q ? `${brief}\n\n${q.text}` : brief,
            ...(q?.attachments.length ? { attachments: q.attachments } : {}),
            ...(profile === undefined &&
            origin === undefined &&
            mount === undefined &&
            run === undefined &&
            !q
              ? {}
              : {
                  data: {
                    ...(profile === undefined ? {} : { profile }),
                    ...(origin === undefined ? {} : { origin }),
                    ...(mount === undefined ? {} : { mount }),
                    ...byRun(run),
                    ...(q ? { quoted: q.data } : {}),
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

    async send(task, said, o = {}) {
      const {
        by,
        quote,
        basis,
        answers = [],
        run,
      }: SendOptions = "stream" in o ? { quote: o } : o;
      const id = taskId(task);
      const t = await get(id);
      const other = by === undefined || by === lead ? undefined : by;
      if (!t && other !== undefined)
        throw new InboxError("not_found", `no task ${id}`);
      /** The run whose task it is says it, so what it has read there counts, and moves. */
      const own = other === undefined && run === t?.run;
      const reopen = t !== null && FINISHED.has(t.status);
      const q = await quoting(quote);
      if (basis !== undefined) {
        const newer = (
          await inbox.history(id, { after: basis, limit: 200 })
        ).filter((e) => {
          if (instructs(e))
            return (saidOf(e)?.by.id ?? lead) !== (other ?? lead);
          const news = taskNews(e.data);
          return news !== undefined && news !== "progress";
        });
        if (newer.length > 0) return { status: "held", entries: newer };
      }
      /** Those it answers: nothing is written when one of them is over. */
      const open: Asked[] = [];
      const named = new Set(typeof answers === "string" ? [answers] : answers);
      for (const x of named) {
        const find = async () => t && (await questionsIn(t)).get(x);
        let a = await find();
        if (!t || !a) throw new QuestionError(x, id);
        // A person's reply that is there already was first.
        const given =
          !a.end && following
            ? await options.questions?.answer(questionFor(t, a))
            : null;
        if (given) {
          await takeAnswer(t, a, given);
          a = (await find()) ?? a;
        }
        if (!a.end) open.push(a);
        // One the lead was asked after all is answered by any message of its.
        else if (a.end.why !== "relayed") return ended(id, a.end.seq, own);
      }
      const from =
        t && other !== undefined ? await teller(t, other) : undefined;
      const words = open.length
        ? text.answer(from ?? null, said, open.map((a) => a.text).join(" / "))
        : from
          ? text.instruction(from, said)
          : said;
      const write = () => {
        const data = {
          ...(reopen ? { task: "reopened" } : {}),
          ...(from
            ? {
                by: from.id,
                ...(from.name === undefined ? {} : { name: from.name }),
              }
            : {}),
          ...(from ? {} : byRun(run)),
          ...(from || open.length ? { said } : {}),
          ...(open.length ? { answers: open.map((a) => a.id) } : {}),
          ...(q ? { quoted: q.data } : {}),
          ...(open[0] ? taskResumed(open[0].id) : {}),
        };
        return inbox.append(
          id,
          {
            author: from ? CREW.id : lead,
            body: {
              text: q ? `${words}\n\n${q.text}` : words,
              ...(q?.attachments.length ? { attachments: q.attachments } : {}),
              ...(Object.keys(data).length ? { data } : {}),
            },
            ...(from && t ? { mentions: [t.worker] } : {}),
            ...(open[0] ? { key: answerKey(open[0].id) } : {}),
          },
          !own ? { basis: null } : basis === undefined ? {} : { basis },
        );
      };
      let r: AppendResult;
      try {
        r = await write();
      } catch (e) {
        // Answered in between.
        if (e instanceof InboxError && e.code === "conflict" && e.entry)
          return ended(id, e.entry.seq, own);
        throw e;
      }
      if (r.status !== "added") return r;
      // One entry has one key: the others it answers are settled beside it.
      for (const a of open.slice(1))
        await inbox
          .append(
            id,
            {
              author: CREW.id,
              kind: "event",
              key: answerKey(a.id),
              body: {
                text: said,
                data: {
                  by: from?.id ?? lead,
                  ...(from?.name === undefined ? {} : { name: from.name }),
                  ...taskResumed(a.id),
                },
              },
            },
            { basis: null },
          )
          .catch((e) => {
            // Answered in between: the worker has that one too.
            if (!(e instanceof InboxError && e.code === "conflict")) throw e;
          });
      if (reopen && !queue.includes(id)) {
        queue.push(id);
        await fill();
        await changed(id);
      }
      return r;
    },

    async stop(task, reason, o = {}) {
      const id = taskId(task);
      const at = await look(id);
      if (!at) throw new InboxError("not_found", `no task ${id}`);
      const own = o.by === lead && o.run === at.task.run;
      const by = own ? undefined : o.by;
      const did =
        !FINISHED.has(at.task.status) &&
        (await end(
          id,
          at.upTo,
          // What is the lead's own is not news to it.
          own ? lead : CREW.id,
          `stopped${by ? ` by ${by}` : ""}${reason ? `: ${reason}` : ""}`,
          { ...taskStopped(by), ...(own ? byRun(o.run) : {}) },
        ).then((r) => r.how === "added"));
      if (did) await halt(id);
      // Someone else's stop: over once its worker is.
      else await halting.get(id)?.over;
      return did;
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
        const said = e.kind === "message" ? saidOf(e) : undefined;
        const item = (
          kind: TimelineItem["kind"],
          by = said?.by.id ?? e.author.id,
        ) => {
          const quoted = instructs(e) ? quotedOf(e.data) : undefined;
          const q = kind === "question" ? questionOf(e) : undefined;
          out.push({
            seq: e.seq,
            at: e.at,
            kind,
            text:
              said?.text ??
              (answersOf(e).length && typeof e.data?.said === "string"
                ? e.data.said
                : wordsOf(e)),
            by,
            ...(q?.options.length ? { options: [...q.options] } : {}),
            ...(quoted ? { quoted } : {}),
          });
        };
        const r = reportOf(e);
        if (r === "cancelled") {
          const by = e.data?.by;
          item("stopped", typeof by === "string" ? by : e.author.id);
        } else if (r === "reopened") item("reopened");
        else if (r !== undefined && (REPORTS as string[]).includes(r))
          item(r as TimelineItem["kind"]);
        else if (instructs(e))
          item(
            e.seq === 1
              ? "brief"
              : answersOf(e).length
                ? "answer"
                : "instruction",
          );
        else if (waitOf(e)) item("waiting");
        else if (resumeOf(e)) item("resumed");
        else if (
          e.author.id === CREW.id &&
          (e.text === text.resume || e.text.startsWith(text.reopened))
        )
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
      const description = `Hand a piece of work to a new worker. It runs on its own while you go on; you are told when it ${options.questions ? "finishes or fails, or asks something nobody but you can be asked," : "asks something, finishes or fails,"} and tell the person what they need to know. The worker knows only the brief and what goes with it: what people said in this stream in this turn goes as written, with their files (\`from\` picks other entries, or none with []). Returns the task ref.${
        listed.length
          ? ` Workers come in profiles: ${listed.map(([k, v]) => `${k} (${v.description})`).join("; ")}.`
          : ""
      }`;
      /** The quote for a call: `from` as given, else what people said in the turn's stream (less what `task` already has). */
      const quoteFor = async (
        from: readonly number[] | undefined,
        scope: LeadScope,
        task?: string,
      ): Promise<{ quote?: Quote; failed?: ToolResult }> => {
        const stream = scope.stream;
        if (from !== undefined && from.length > 0 && stream === undefined)
          return {
            failed: fail(
              "invalid_input",
              "no stream to quote from in this turn",
              {
                issues: [{ path: "from", message: "this turn has no stream" }],
              },
            ),
          };
        if (stream === undefined) return {};
        const seqs = from ?? (await heardIn(scope, task));
        return seqs.length > 0 ? { quote: { stream, seqs } } : {};
      };
      const quoteFailed = (e: unknown) => {
        if (!(e instanceof QuoteError)) throw e;
        return fail("invalid_input", e.message, {
          issues: [{ path: "from", message: e.message }],
        });
      };
      /** What the result says about the quote written (`data`) out of the one asked for. */
      const quotedNote = (
        data: Record<string, unknown> | undefined,
        asked: Quote | undefined,
      ) => {
        const q = quotedOf(data);
        if (!q) return "";
        const left = new Set(asked?.seqs).size - q.seqs.length;
        return ` ${q.seqs.length} entr${q.seqs.length === 1 ? "y" : "ies"} of ${ref.stream(q.stream)} went with it as written${left > 0 ? `; ${left} older left out` : ""}.`;
      };
      const start = async (
        input: {
          title: string;
          brief: string;
          profile?: string;
          from?: number[];
        },
        scope: LeadScope,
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
        const { quote, failed } = await quoteFor(input.from, scope);
        if (failed) return failed;
        const { from: _, ...rest } = input;
        let t: Task;
        try {
          t = await crew.create({
            ...rest,
            ...(scope.stream === undefined ? {} : { origin: scope.stream }),
            ...(scope.mount === undefined ? {} : { mount: scope.mount }),
            ...byRun(scope.run),
            ...(quote ? { quote } : {}),
          });
        } catch (e) {
          return quoteFailed(e);
        }
        const brief = quote
          ? (await inbox.history(t.id, { limit: 1 }))[0]
          : undefined;
        return ok(
          t,
          `Started ${t.ref} (${t.status}).${quotedNote(brief?.data, quote)}`,
        );
      };
      const title = s.string({ min: 1 }).describe("A short name for the task.");
      const brief = s
        .string({ min: 1 })
        .describe("What to do, with everything needed to do it.");
      const from = s
        .array(s.integer({ min: 1 }), { max: 50 })
        .describe(
          "Seqs (#n) of entries in this turn's stream to give the worker as written, with their files. Default: what people said there in this turn. [] for none.",
        )
        .optional();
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
                from,
              }),
              effect: "write",
              run: (input, ctx: { scope: LeadScope }) =>
                start(input, ctx.scope),
            })
          : defineTool({
              name: names.start,
              description,
              input: s.object({ title, brief, from }),
              effect: "write",
              run: (input, ctx: { scope: LeadScope }) =>
                start(input, ctx.scope),
            });
      return [
        startTool(),
        defineTool({
          name: names.send,
          description:
            "Send a task's worker more instructions, or the answer to its question. A question people were asked stays open for them unless `answers` names it. Sent to a finished task, it reopens it: the same worker picks up where it left off. What people said in this stream in this turn that the task does not have yet goes with it as written, with their files (`from` picks other entries, or none with []).",
          input: s.object({
            task: s.string().describe("The task ref (inbox:stream/<id>)."),
            text: s.string({ min: 1 }),
            answers: s
              .array(s.string(), { min: 1, max: 8 })
              .describe(
                `Ids of questions people were asked (in the task list, ${names.list}) that this answers: they are not asked any more.`,
              )
              .optional(),
            from,
          }),
          effect: "write",
          run: async (input, ctx: { scope: LeadScope }) => {
            const denied = leadOnly(ctx.scope);
            if (denied) return denied;
            const t = await taskFor(input.task, ctx.scope);
            if (!t) return fail("not_found", `no task ${input.task}`);
            const reopened = FINISHED.has(t.status);
            const { quote, failed } = await quoteFor(
              input.from,
              ctx.scope,
              t.id,
            );
            if (failed) return failed;
            let r: Awaited<ReturnType<Crew["send"]>>;
            try {
              r = await crew.send(t.id, input.text, {
                ...(quote ? { quote } : {}),
                ...(input.answers ? { answers: input.answers } : {}),
                ...byRun(ctx.scope.run),
              });
            } catch (e) {
              if (e instanceof QuestionError)
                return fail("invalid_input", e.message, {
                  issues: [{ path: "answers", message: e.message }],
                });
              return quoteFailed(e);
            }
            if (r.status === "held")
              return fail("held", "nothing was sent: this came first", {
                retry: "fix_input",
                details: { entries: r.entries.map((e) => e.text) },
              });
            return ok(
              { seq: r.entry.seq, ...(reopened ? { reopened: true } : {}) },
              `${reopened ? `Reopened ${t.ref}.` : "Sent."}${quotedNote(r.entry.body.data, quote)}`,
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
          run: async (input, ctx: { scope: LeadScope }) => {
            const denied = leadOnly(ctx.scope);
            if (denied) return denied;
            const t = await taskFor(input.task, ctx.scope);
            if (!t) return fail("not_found", `no task ${input.task}`);
            const by = { by: lead, ...byRun(ctx.scope.run) };
            if (await crew.stop(t.id, input.reason, by))
              return ok({ task: t.ref }, "Stopped.");
            const now = await crew.get(t.id);
            return ok(
              { task: t.ref },
              `Nothing to stop: it had ended already. ${t.ref} is ${now?.status ?? t.status}.`,
            );
          },
        }),
        defineTool({
          name: names.list,
          description:
            "List tasks: open ones, or all with `all`. A task's whole exchange reads with inbox_read on its ref.",
          input: s.object({ all: s.boolean().optional() }),
          effect: "read",
          idempotent: true,
          run: async (input, ctx: { scope: LeadScope }) => {
            const denied = leadOnly(ctx.scope);
            if (denied) return denied;
            const { mount } = ctx.scope;
            const tasks = (await crew.list({ all: input.all ?? false })).filter(
              (t) =>
                hasTask(t, ctx.scope) &&
                (mount === undefined || t.mount === mount),
            );
            const now = new Date().toISOString();
            return ok(
              tasks,
              tasks.length
                ? tasks.map((t) => line(t, now, true)).join("\n")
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
            "Report on your task to the one who gave it. `progress`: where you are (does not interrupt). `question`: something you need answered, one per call, with `options` when it is a choice; then end your turn, the answer comes as a message. `done`: the result, complete: it is all they get. `failed`: why it cannot be done.",
          input: s.object({
            status: s.enum(REPORTS),
            text: s
              .string({ min: 1 })
              .describe(
                "What to say. People may read it as you write it, without knowing your task: a question should be clear by itself.",
              ),
            options: s
              .array(s.string({ min: 1 }), { min: 1, max: 8 })
              .describe("For a question: the choices, as short labels.")
              .optional(),
            recommended: s
              .string()
              .describe("The option you would choose, as in `options`.")
              .optional(),
            freeText: s
              .boolean()
              .describe(
                "Whether a question with options may be answered in other words too. Default true.",
              )
              .optional(),
          }),
          effect: "write",
          run: async (input, ctx) => {
            const stream = ctx.scope.stream;
            const at = stream ? await look(taskId(stream)) : null;
            if (!at || at.task.worker !== ctx.scope.reader)
              return fail("denied", "not working on a task");
            const t = at.task;
            const labels = (input.options ?? []).map((o) => o.trim());
            const best = input.recommended?.trim();
            const bad = (path: string, message: string) =>
              fail("invalid_input", `${path}: ${message}`, {
                issues: [{ path, message }],
              });
            for (const k of ["options", "recommended", "freeText"] as const)
              if (input.status !== "question" && input[k] !== undefined)
                return bad(k, "only a question has it");
            if (
              labels.some((l) => !l) ||
              new Set(labels.map((l) => l.toLowerCase())).size < labels.length
            )
              return bad("options", "each needs a text of its own");
            if (best !== undefined && !labels.includes(best))
              return bad("recommended", "not one of the options");
            if (input.freeText === false && labels.length === 0)
              return bad(
                "freeText",
                "without options there is no other answer",
              );
            if (FINISHED.has(t.status)) return overFor(t.ref, t.status, t.last);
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
            if (ENDS.has(input.status)) {
              const r = await end(t.id, at.upTo, t.worker, input.text, {
                task: input.status,
              });
              if (r.how === "over")
                return overFor(
                  t.ref,
                  reportOf(r.entry.body),
                  r.entry.body.text,
                );
              void changed(t.id);
              return ok({ seq: r.entry.seq }, "Reported.");
            }
            const origin =
              input.status === "question" &&
              following &&
              t.origin !== undefined &&
              t.run === undefined
                ? await inbox.stream(t.origin)
                : null;
            const people = origin?.members.some((m) => m.kind === "person");
            const question = {
              text: input.text,
              options: labels,
              ...(best === undefined ? {} : { recommended: best }),
              freeText: input.freeText ?? true,
            };
            const r = await inbox.append(
              t.id,
              {
                author: t.worker,
                kind: "event",
                body: {
                  text: asText(question),
                  data: {
                    task: input.status,
                    ...(origin && people
                      ? {
                          // Asked once this is written (`follow`), so it is in the record whatever comes.
                          question: { ...question, since: origin.seq },
                          ...taskWaiting(newQuestion()),
                        }
                      : labels.length
                        ? { question }
                        : {}),
                  },
                },
              },
              { basis: null },
            );
            void changed(t.id);
            return ok(
              { seq: r.status === "held" ? null : r.entry.seq },
              people
                ? "Asked the people the task came from. The answer comes as a message."
                : "Reported.",
            );
          },
        }),
      ];
    },

    leadSource(run) {
      return {
        id: "crew",
        async blocks(scope: ContextScope): Promise<Block[]> {
          if (scope.opening) return [];
          const tasks = (await crew.list()).filter((t) => t.run === run);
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

    runOf: (st) => (isTask(st) ? (runs.get(st.id) ?? null) : undefined),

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
  source?: RunOptions["source"];
  store?: RunStore;
  /** More run options; `policies` come after the crew's reminder (default: transient retries). */
  run?: Partial<
    Omit<
      RunOptions,
      "reader" | "conversation" | "inbox" | "engine" | "driver" | "chat"
    >
  >;
}

/** A worker's wake rule: its lead is an agent that gave it work, so what waits on it wakes it as a person's would. */
export const workerClassify = (item: InboxItem): WakeClass =>
  item.waitingUnread > 0 ? "person" : "never";

/**
 * What a worker is not told: its lead's messages are not optional to answer
 * (`InboxText.fromAgents`), and it answers with its report, not the inbox
 * tools it does not have (`InboxText.inline`, `InboxText.answer`).
 */
export const workerText = {
  fromAgents: () => "",
  inline: () => "",
  answer: () => "",
};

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
    wake: { classify: workerClassify, ...parts.run?.wake },
    words: parts.run?.words ?? { ...inboxText(), ...workerText },
    ...(parts.source ? { source: parts.source } : {}),
    ...(parts.store ? { store: parts.store } : {}),
    policies: [
      request.policy,
      ...(parts.run?.policies ?? [retryTransient(), resendOverflow()]),
    ],
  });
  const off = run.on(request.observe);
  await run.start();
  return {
    run,
    stop: () => run.stop(),
    close: async (o) => {
      off();
      await run.close(o);
    },
  };
}
