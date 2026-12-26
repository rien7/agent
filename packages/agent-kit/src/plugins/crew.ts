/**
 * A crew: the agent hands tasks to workers that run on their own
 * (`@rien7/agent-run/crew`). Each worker is assembled with its own plugins,
 * on the profile's runtime (default the agent's), and has no inbox tools,
 * only the report tool.
 *
 * Profiles are kinds of worker the host declares (a model, a runtime,
 * tools); the lead picks one at task start, or `choose` does.
 */

import type { Member } from "@rien7/agent-inbox";
import {
  type Crew,
  type CrewOptions,
  type CrewText,
  createCrew,
  type Report,
  type Task,
  taskClassify,
} from "@rien7/agent-run/crew";
import type { ToolPolicy } from "@rien7/agent-tools";
import type {
  AgentPlugin,
  AttachMeta,
  RuntimeAdapter,
  TurnScope,
} from "../types.ts";

export interface WorkerProfile {
  /** What it is good for: shown to the lead with the start tool. */
  description: string;
  /** Its runtime; default the agent's. */
  runtime?: RuntimeAdapter;
  /** Passed to the runtime on attach (`session: { model }` for oar, say). */
  meta?: AttachMeta;
  /** On top of the common worker plugins. */
  plugins?: readonly AgentPlugin[];
  /** Recall over its task; default as `worker.recall`. */
  recall?: boolean;
  /** Tool policies for its workers, after the common ones (`onlyEffects` for a read-only kind, say). */
  toolPolicies?: readonly ToolPolicy<TurnScope>[];
}

export interface CrewPluginOptions {
  /** Workers at once; default 3. */
  max?: number;
  /** What every worker gets on top of reporting. */
  worker?: {
    plugins?: readonly AgentPlugin[];
    /** Recall over its task; default false. */
    recall?: boolean;
    /** Tool policies for every worker, after the kit's. */
    toolPolicies?: readonly ToolPolicy<TurnScope>[];
    /** Its member in the task; default `{ id: "worker:<task>", kind: "agent" }`. */
    member?: (task: string) => Member;
  };
  /** Kinds of worker the lead may choose from. */
  profiles?: Readonly<Record<string, WorkerProfile>>;
  /** The profile when the lead names none. */
  choose?: (input: { title: string; brief: string }) => string | undefined;
  /** Reports that wake the lead; default question, done, failed. */
  wakeOn?: readonly Report[];
  /** Tool name prefix; default none. */
  prefix?: string;
  text?: Partial<CrewText>;
  /** More options for worker runs; their policies come after the report reminder. */
  run?: CrewOptions["run"];
  id?: () => string;
}

export interface CrewPlugin extends AgentPlugin {
  /** The crew, once set up (tasks for a UI, say). */
  crew(): Crew;
}

export function crew(options: CrewPluginOptions = {}): CrewPlugin {
  let made: Crew | null = null;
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
    setup(ctx) {
      const c: Crew = createCrew({
        inbox: ctx.inbox,
        lead: ctx.agent,
        ...(options.max === undefined ? {} : { max: options.max }),
        ...(options.run ? { run: options.run } : {}),
        ...(options.id ? { id: options.id } : {}),
        ...(options.worker?.member ? { worker: options.worker.member } : {}),
        ...(options.prefix ? { prefix: options.prefix } : {}),
        ...(options.text ? { text: options.text } : {}),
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
        spawn: async ({ task, conversation, scope }) => {
          const profile = profileOf(task);
          const turn = (): TurnScope | null => {
            const s = scope();
            return s
              ? {
                  agent: task.worker,
                  conversation,
                  turn: s.turn,
                  ...(s.stream === undefined ? {} : { stream: s.stream }),
                }
              : null;
          };
          const w = await ctx.assemble({
            agent: task.worker,
            conversation,
            turn,
            chat: task.id,
            focus: () => [task.id],
            inboxTools: false,
            recall: profile?.recall ?? options.worker?.recall ?? false,
            ...(profile?.runtime ? { runtime: profile.runtime } : {}),
            toolPolicies: [
              ...(options.worker?.toolPolicies ?? []),
              ...(profile?.toolPolicies ?? []),
            ],
            meta: {
              ...profile?.meta,
              task: { id: task.id, title: task.title },
              ...(task.profile === undefined ? {} : { profile: task.profile }),
            },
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
                }),
              },
              ...(options.worker?.plugins ?? []),
              ...(profile?.plugins ?? []),
            ],
          });
          await w.start();
          return {
            engine: w.engine,
            driver: w.driver,
            source: w.source,
            close: () => w.close(),
          };
        },
      });
      made = c;
      const wakes = taskClassify(() => "never", options.wakeOn);
      return {
        sources: [c.leadSource()],
        tools: [
          {
            tools: c.leadTools(),
            scope: (t) => ({
              reader: t.agent,
              turn: t.turn,
              ...(t.stream === undefined ? {} : { stream: t.stream }),
            }),
          },
        ],
        classify: (item) => (wakes(item) === "person" ? "person" : undefined),
        start: () => c.start(),
        close: () => c.close(),
      };
    },
  };
}
