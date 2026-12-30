/**
 * `journal()`: the agent's recent turns, kept in its plugin storage to go
 * over: why each ran, its steps (tools, notices, approvals, stalls, tasks),
 * how it ended, and the screenings between turns. One agent per plugin
 * value; read it through the value (`list`, `get`, `screens`).
 */

import {
  createJournal,
  type Journal,
  type JournalOptions,
} from "../journal.ts";
import type { AgentPlugin } from "../types.ts";

export * from "../journal.ts";

export type JournalPluginOptions = Pick<
  JournalOptions,
  "keep" | "maxSteps" | "flushMs"
>;

export type JournalPlugin = AgentPlugin &
  Pick<Journal, "list" | "get" | "screens">;

export function journal(o: JournalPluginOptions = {}): JournalPlugin {
  let j: Journal | null = null;
  const of = () => {
    if (!j) throw new Error("journal: not installed in an agent");
    return j;
  };
  return {
    name: "journal",
    runs: true,
    setup(ctx) {
      if (j) throw new Error("journal: one agent per plugin value");
      const made = createJournal(ctx.kv(), { ...o, now: ctx.now });
      j = made;
      return {
        observe: {
          run: (e, run) => made.run(e, run),
          tool: (e, t) => made.tool(e, t),
        },
        close: () => made.close(),
      };
    },
    list: (q) => of().list(q),
    get: (turn) => of().get(turn),
    screens: (q) => of().screens(q),
  };
}
