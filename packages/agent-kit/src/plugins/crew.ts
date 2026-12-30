/**
 * A crew: the agent hands tasks to workers that run on their own
 * (`@rien7/agent/run/crew`). Each worker is assembled with its own plugins,
 * on the profile's runtime (default the agent's), and has no inbox tools,
 * only the report tool.
 *
 * Profiles are kinds of worker the host declares (a model, a runtime,
 * tools); the lead picks one at task start, or `choose` does.
 */

import type { Trace, TraceAction, TraceNote } from "@rien7/agent-context/core";
import type { InboxItem, Member } from "@rien7/agent-inbox";
import {
  type RunOptions,
  resendOverflow,
  retryTransient,
  runDefaults,
  type WakePolicy,
} from "@rien7/agent-run";
import {
  type Crew,
  type CrewOptions,
  type CrewText,
  type CrewToolNames,
  createCrew,
  crewToolNames,
  TASK_KIND,
  type Task,
  type TaskNews,
  taskClassify,
  taskEndKey,
  taskNews,
  taskResumed,
  taskStopped,
  taskWaiting,
  workerClassify,
  workerText,
} from "@rien7/agent-run/crew";
import type { ToolPolicy } from "@rien7/agent-tools";
import { capabilitiesOf, mergeCapabilities } from "../agent.ts";
import { routeApprove } from "../approvals.ts";
import { kitDefaults } from "../defaults.ts";
import { questionAsks } from "../questions.ts";
import type { SkillInput } from "../skills.ts";
import type {
  AgentPlugin,
  Approve,
  AttachMeta,
  CancelWork,
  Capabilities,
  RuntimeAdapter,
  TurnScope,
} from "../types.ts";

export interface WorkerProfile extends Capabilities {
  /** What it is good for: shown to the lead with the start tool. */
  description: string;
  /** Its runtime; default the agent's. */
  runtime?: RuntimeAdapter;
  /** Passed to the runtime on attach (`session: { model }` for oar, say). */
  meta?: AttachMeta;
  /** On top of the common worker plugins. */
  plugins?: readonly AgentPlugin[];
  /** Recall over its task. Default: `worker.recall`. */
  recall?: boolean;
  /** Tool policies for its workers, after the common ones (`onlyEffects` for a read-only kind, say). */
  toolPolicies?: readonly ToolPolicy<TurnScope>[];
  /** Its workers' approvals. Default: `worker.approvals`. */
  approvals?: WorkerApprovals;
}

/**
 * A worker's approvals: `owner` (kitDefaults.crew.approvals) asks the kit's approve with the
 * task's origin as `where`, so people decide; `deny` refuses them all (work
 * nobody watches). Never the lead: an approval is a person's call.
 */
export type WorkerApprovals = "owner" | "deny";

/**
 * Who is asked what a worker asks: `origin`, the people of the stream its
 * task came from (an ask there, in the worker's words; the lead where nobody
 * can be asked), or always the `lead`.
 */
export type WorkerQuestions = "origin" | "lead";

export interface CrewPluginOptions {
  /** Workers at once. Default: runDefaults.crew.max (`@rien7/agent/run`). */
  max?: number;
  /** What every worker gets on top of reporting (tools, MCP servers… given directly, or plugins). */
  worker?: Capabilities & {
    plugins?: readonly AgentPlugin[];
    /** Recall over its task. Default: kitDefaults.crew.recall. */
    recall?: boolean;
    /** Tool policies for every worker, after the kit's. */
    toolPolicies?: readonly ToolPolicy<TurnScope>[];
    /** Default: kitDefaults.crew.approvals. */
    approvals?: WorkerApprovals;
    /** Its member in the task; default `createCrew`'s (`@rien7/agent/run/crew`): `{ id: "worker:<task>", kind: "agent" }`. */
    member?: (task: string) => Member;
  };
  /** Kinds of worker the lead may choose from. */
  profiles?: Readonly<Record<string, WorkerProfile>>;
  /** The profile when the lead names none. */
  choose?: (input: { title: string; brief: string }) => string | undefined;
  /** Default: kitDefaults.crew.questions. */
  questions?: WorkerQuestions;
  /** What wakes the lead: reports, and what others did (`TaskNews`). Default: runDefaults.taskClassify.on (`@rien7/agent/run`). */
  wakeOn?: readonly TaskNews[];
  /** Tool name prefix. Default: runDefaults.crew.prefix (`@rien7/agent/run`). */
  prefix?: string;
  text?: Partial<CrewText>;
  /** How much of what people said goes with a brief or an instruction as written. Default: runDefaults.quote (`@rien7/agent/run`). */
  quote?: CrewOptions["quote"];
  /** What the lead's sessions are told about tasks; false: nothing. */
  instructions?: false | string;
  /** How to hand work off, as a skill for the lead; false: none. */
  skill?: false | SkillInput;
  /** More options for worker runs (wake, watchdog…); their `policies` come after the report reminder (default: transient retries). */
  run?: Partial<
    Omit<
      RunOptions,
      | "reader"
      | "conversation"
      | "inbox"
      | "engine"
      | "driver"
      | "chat"
      | "source"
      | "store"
      | "wake"
    >
  > & { wake?: Partial<WakePolicy> };
  id?: () => string;
}

/** What a task's worker did, from its trace: for a UI's detail view. */
export interface TaskActivity {
  /** Its todo list, as it last wrote it. */
  plan: Trace["plan"];
  /** Its last actions (tools, the runtime's included), oldest first; failed ones marked. */
  actions: TraceAction[];
  /** Its last words of its last turns. */
  notes: TraceNote[];
  /** Calls running now. */
  running: { tool: string; at: string; input?: string }[];
  /** Its worker is running in this process. */
  live: boolean;
}

export interface CrewPlugin extends AgentPlugin {
  /** The crew, once set up (tasks, `timeline`, `stop` for a UI). */
  crew(): Crew;
  /** What a task's worker did (live, or as kept in the kit's store); null: nothing kept. `actions` default: kitDefaults.crew.actions. */
  activity(
    task: string,
    options?: { actions?: number },
  ): Promise<TaskActivity | null>;
}

export function crew(options: CrewPluginOptions = {}): CrewPlugin {
  let made: Crew | null = null;
  let traceOf: ((conversation: string) => Promise<Trace | null>) | null = null;
  /** Workers running in this process, by task. */
  const workers = new Map<
    string,
    { engine: { trace(c: string): Promise<Trace | null> } }
  >();
  const profiles = options.profiles ?? {};
  const profileOf = (t: Task) =>
    t.profile !== undefined && Object.hasOwn(profiles, t.profile)
      ? profiles[t.profile]
      : undefined;
  return {
    name: "crew",
    crew: () => {
      if (!made) throw new Error("crew is not set up");
      return made;
    },
    async activity(task, o = {}) {
      if (!made || !traceOf) throw new Error("crew is not set up");
      const t = await made.get(task);
      if (!t) return null;
      const conversation = `task:${t.id}`;
      const w = workers.get(t.id);
      const trace = w
        ? await w.engine.trace(conversation)
        : await traceOf(conversation);
      if (!trace) return null;
      return {
        plan: trace.plan,
        actions: trace.actions.slice(-(o.actions ?? kitDefaults.crew.actions)),
        notes: trace.notes,
        running: Object.values(trace.open).map((c) => ({ ...c })),
        live: w !== undefined,
      };
    },
    setup(ctx) {
      traceOf = ctx.trace;
      // One level: a worker does not start workers.
      const nested = [
        ...(options.worker?.plugins ?? []).map((p) => ["worker", p] as const),
        ...Object.entries(profiles).flatMap(([name, pr]) =>
          (pr.plugins ?? []).map((p) => [`profile ${name}`, p] as const),
        ),
      ].find(([, p]) => p.name === "crew");
      if (nested)
        throw new Error(
          `workers do not start workers: the ${nested[0]} plugins include crew`,
        );
      const questions = options.questions ?? kitDefaults.crew.questions;
      const c: Crew = createCrew({
        inbox: ctx.inbox,
        lead: ctx.agent,
        ...(questions === "origin"
          ? { questions: questionAsks(ctx.inbox) }
          : {}),
        ...(options.max === undefined ? {} : { max: options.max }),
        ...(options.id ? { id: options.id } : {}),
        ...(options.worker?.member ? { worker: options.worker.member } : {}),
        ...(options.prefix ? { prefix: options.prefix } : {}),
        ...(options.text ? { text: options.text } : {}),
        ...(ctx.mounts ? { mountName: ctx.mounts.name } : {}),
        ...(options.quote ? { quote: options.quote } : {}),
        ...(options.choose ? { choose: options.choose } : {}),
        ...(Object.keys(profiles).length
          ? {
              profiles: Object.fromEntries(
                Object.entries(profiles).map(([k, v]) => [
                  k,
                  { description: v.description },
                ]),
              ),
            }
          : {}),
        start: async ({ task, conversation, policy, observe }) => {
          const profile = profileOf(task);
          const { wake, policies, ...run } = options.run ?? {};
          const mode =
            profile?.approvals ??
            options.worker?.approvals ??
            kitDefaults.crew.approvals;
          const kitApprove = ctx.approve;
          const approve: Approve | undefined =
            mode === "deny" || (kitApprove && !task.origin)
              ? // It allows nothing, so nothing for good either.
                Object.assign(async () => "deny" as const, {
                  knowsOnlyFor: true as const,
                })
              : kitApprove
                ? routeApprove(kitApprove, (r) => ({
                    ...r,
                    where: task.origin as string,
                    principal: `${ctx.agent}/crew/${task.profile ?? "worker"}`,
                    context: `${task.ref} ${task.title}`,
                    waitMarks: {
                      waiting: taskWaiting,
                      resumed: taskResumed,
                      stopped: () => taskStopped(),
                      stopKey: () => taskEndKey(ctx.inbox, task.id),
                    },
                  }))
                : undefined;
          const w = await ctx.spawn({
            ...(approve ? { approve } : {}),
            id: task.worker,
            conversation,
            chat: task.id,
            inboxTools: false,
            recall:
              profile?.recall ??
              options.worker?.recall ??
              kitDefaults.crew.recall,
            ...(profile?.runtime ? { runtime: profile.runtime } : {}),
            toolPolicies: [
              ...(options.worker?.toolPolicies ?? []),
              ...(profile?.toolPolicies ?? []),
            ],
            meta: {
              ...profile?.meta,
              task: {
                id: task.id,
                title: task.title,
                ...(task.mount === undefined ? {} : { mount: task.mount }),
              },
              ...(task.profile === undefined ? {} : { profile: task.profile }),
            },
            ...mergeCapabilities(
              capabilitiesOf(options.worker ?? {}),
              capabilitiesOf(profile ?? {}),
            ),
            plugins: [
              {
                name: "crew-worker",
                setup: () => ({
                  sources: [c.workerSource()],
                  tools: [
                    {
                      tools: c.workerTools(),
                      scope: (t) => ({
                        reader: t.agent,
                        turn: t.turn,
                        stream: t.stream ?? task.id,
                      }),
                    },
                  ],
                  turnPolicies: [policy],
                  observe: { run: observe },
                }),
              },
              ...(options.worker?.plugins ?? []),
              ...(profile?.plugins ?? []),
            ],
            // No answer reminder: a worker answers by reporting.
            turnPolicies: policies ?? [retryTransient(), resendOverflow()],
            wake: { classify: workerClassify, ...wake },
            inboxText: workerText,
            run,
          });
          try {
            await w.start();
          } catch (e) {
            await w.close().catch(() => undefined);
            throw e;
          }
          workers.set(task.id, w);
          // Where to find the worker's own traces: its agent and conversation.
          const facts = {
            task: task.id,
            worker: task.worker,
            conversation,
            ...(task.profile === undefined ? {} : { profile: task.profile }),
          };
          ctx.telemetry.point("worker", { ...facts, state: "started" });
          return {
            stop: () => w.run.stop(),
            close: async (o) => {
              workers.delete(task.id);
              await w.close(o);
              ctx.telemetry.point("worker", { ...facts, state: "closed" });
            },
          };
        },
      });
      made = c;
      const isOver = (t: Task) =>
        t.status === "done" ||
        t.status === "failed" ||
        t.status === "cancelled";
      /** The crew's own stop, unless the record says the task is over. */
      const cancelling =
        (task: string): CancelWork =>
        async ({ by, reason }) => {
          if (!(await c.get(task))) return false;
          return c.stop(task, reason, by === undefined ? {} : { by });
        };
      const told = new Set<string>();
      const tell = (t: Task) => {
        const over = isOver(t);
        // Said again as its worker is released: it was over then.
        if (over && !told.delete(t.id)) return;
        if (!over) told.add(t.id);
        // Without a time of its own it keeps the one it was first told at.
        const startedAt = Date.parse(t.startedAt);
        ctx.work(
          t.id,
          {
            title: t.title,
            status: t.status,
            stream: t.id,
            ...(t.origin === undefined ? {} : { origin: t.origin }),
            ...(t.mount === undefined ? {} : { mount: t.mount }),
            agent: t.worker,
            ...(Number.isNaN(startedAt) ? {} : { startedAt }),
          },
          over ? undefined : cancelling(t.id),
        );
        if (over) ctx.work(t.id, null);
      };
      c.on((e) => {
        if (e.kind === "task") tell(e.task);
      });
      const names = crewToolNames(options.prefix);
      const lead = c.leadTools();
      const wakes = taskClassify(() => "never", options.wakeOn);
      const wakeOn = new Set<unknown>(
        options.wakeOn ?? runDefaults.taskClassify.on,
      );
      /** By task, the last entry that wakes the lead: a note written after it (a held call that ended with the task, say) does not hide it. */
      const news = new Map<string, number>();
      const isNews = (item: InboxItem) =>
        item.seen < (news.get(item.stream) ?? 0);
      return {
        ...(options.instructions === false
          ? {}
          : {
              instructions:
                options.instructions ??
                crewInstructions(crewToolNames(options.prefix), questions),
            }),
        ...(options.skill === false
          ? {}
          : {
              skills: [
                options.skill ??
                  crewSkill(crewToolNames(options.prefix), questions),
              ],
            }),
        sources: [c.leadSource()],
        // Used by mount point, a task is filed under one, and stays the lead's to steer whatever is open.
        tools: (["label", "none"] as const).map((as) => ({
          tools: lead.filter(
            (t) =>
              (t.name === names.start || t.name === names.list) ===
              (as === "label"),
          ),
          mounts: { as },
          scope: (t: TurnScope) => ({
            reader: t.agent,
            turn: t.turn,
            ...(t.stream === undefined ? {} : { stream: t.stream }),
            ...(t.read ? { read: t.read } : {}),
            ...(t.mount === undefined ? {} : { mount: t.mount }),
          }),
        })),
        observe: {
          inbox: (e) => {
            if (e.kind === "seen") {
              if (
                e.reader === ctx.agent &&
                e.seen >= (news.get(e.stream) ?? Infinity)
              )
                news.delete(e.stream);
            } else if (
              e.kind === "appended" &&
              e.stream.kind === TASK_KIND &&
              e.entry.author.id !== ctx.agent &&
              e.stream.members.some((m) => m.id === ctx.agent) &&
              wakeOn.has(taskNews(e.entry.body.data))
            )
              news.set(e.stream.id, e.entry.seq);
          },
        },
        classify: (item) =>
          isNews(item) || wakes(item) === "person" ? "person" : undefined,
        async start() {
          await c.start();
          // Those from before a restart that still queue.
          for (const t of await c.list().catch(() => [])) tell(t);
        },
        close: () => c.close(),
      };
    },
  };
}

/** What the lead's sessions are told about tasks, naming the tools. */
export const crewInstructions = (
  n: CrewToolNames,
  questions: WorkerQuestions = kitDefaults.crew.questions,
) =>
  `Work that takes long or many steps can go to a task: ${n.start} gives it to a worker with a brief. The worker reports in the task's stream; done, failed and question reports wake you. ${n.send} adds to a task or reopens a finished one, ${n.stop} ends one, ${n.list} lists them. ${
    questions === "origin"
      ? "What a worker asks goes, in its own words, to the people in the stream the task came from, and their answer to the worker: you need not pass on either, and only a question nobody there can be asked wakes you. Results reach nobody but you: what people should know of them, you tell them."
      : "Workers reach nobody but you: what people should know, you tell them."
  } How to hand work off well: the skill crew-delegation.`;

/** How to hand work off: read before starting or steering tasks. */
export const crewSkill = (
  n: CrewToolNames,
  questions: WorkerQuestions = kitDefaults.crew.questions,
): SkillInput => ({
  name: "crew-delegation",
  description:
    "Handing work to tasks: when to, how to write the brief, and what to do with reports and results.",
  body: `# Handing work off

## When

- A task suits work that takes long, many steps, or reading at length, while you stay free to answer.
- Do it yourself when it is quick, or when you would spend longer writing the brief than doing it.
- Independent pieces can run as tasks at once; dependent ones go one after another, or in one task.

## The brief (${n.start})

The worker sees only the brief and its task's stream: no other stream. What people said in this stream in this turn goes with the brief as they wrote it, with their files, so do not retell it; pick other entries with \`from\` (their #seq), or none with []. Write the rest so it can be done from the brief and those words alone:

- the goal, in one sentence;
- what is already known, and where it is;
- what must not be done, or how far it may go;
- what done looks like, and what the report should contain.

Choose a profile when the work fits one.

## While it runs

${
  questions === "origin"
    ? `- A worker's question is asked where the task came from, as it wrote it, and people's answer goes to it as they wrote it. ${n.list} shows both. If you know the answer already, or someone gives it in a message of their own and not in reply to the question, give it with ${n.send} and the question's id in \`answers\`: nobody is asked any more then. Without \`answers\` it is one more instruction, and the question stays open.
- A question report that wakes you is one only you can be asked: answer it with ${n.send}.`
    : `- A question report waits for you: answer it with ${n.send}.`
}
- People can write to a worker themselves; ${n.list} shows what they said. It acts on that as on yours.
- Progress reports need no answer.
- Add what you learn that changes the work with ${n.send}; stop what is no longer needed with ${n.stop}.

## Results

- Check a result against the brief before passing it on; send it back with ${n.send} when it falls short.
- Tell the people who asked what they need, in their stream, in your own words.
- More work on the same thing: ${n.send} to the finished task reopens it with its history; a new task starts from nothing.
`,
});
