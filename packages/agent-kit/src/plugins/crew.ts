/**
 * A crew: the agent hands tasks to workers that run on their own
 * (`@rien7/agent-run/crew`). Each worker is assembled on the same runtime
 * with its own plugins; it has no inbox tools, only `task_report`.
 */

import {
  type Crew,
  type CrewOptions,
  createCrew,
  taskClassify,
} from "@rien7/agent-run/crew";
import type { AgentPlugin, TurnScope } from "../types.ts";

export interface CrewPluginOptions {
  /** Workers at once; default 3. */
  max?: number;
  /** What every worker gets on top of reporting (its own tools, memory…). */
  worker?: {
    plugins?: readonly AgentPlugin[];
    /** Recall over its task; default false. */
    recall?: boolean;
  };
  /** More options for worker runs. */
  run?: CrewOptions["run"];
  id?: () => string;
}

export interface CrewPlugin extends AgentPlugin {
  /** The crew, once set up (tasks for a UI, say). */
  crew(): Crew;
}

export function crew(options: CrewPluginOptions = {}): CrewPlugin {
  let made: Crew | null = null;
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
        spawn: async ({ task, conversation, scope }) => {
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
            recall: options.worker?.recall ?? false,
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
      const lead = taskClassify(() => "never");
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
        classify: (item) => (lead(item) === "person" ? "person" : undefined),
        start: () => c.start(),
        close: () => c.close(),
      };
    },
  };
}
