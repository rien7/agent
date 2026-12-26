/**
 * `journal()`: the agent's recent turns, kept in its plugin storage to go
 * over: why each ran, its steps (tools, notices, approvals, stalls, tasks),
 * how it ended, and the screenings between turns. One agent per plugin
 * value; read it through the value (`list`, `get`, `screens`).
 */

import { createJournal, type Journal } from "../journal.ts";
import type { AgentPlugin } from "../types.ts";

export * from "../journal.ts";

export interface JournalPluginOptions {
  /** Turns kept. Default: kitDefaults.journal.keep. */
  keep?: number;
  /** Steps kept per turn. Default: kitDefaults.journal.maxSteps. */
  maxSteps?: number;
}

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
    setup(ctx) {
      if (j) throw new Error("journal: one agent per plugin value");
      const made = createJournal(ctx.kv(), { ...o, now: ctx.now });
      j = made;
      return {
        observe: { run: (e) => made.run(e), tool: (e, t) => made.tool(e, t) },
        close: () => made.flush(),
      };
    },
    list: (q) => of().list(q),
    get: (turn) => of().get(turn),
    screens: (q) => of().screens(q),
  };
}
