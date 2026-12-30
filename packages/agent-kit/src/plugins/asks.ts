/**
 * `asks()`: the agent asks the people in a stream to choose (`ask_person`).
 * The ask is the agent's own message; the answer is a reply, which wakes it
 * like any message. When one comes, the ask is edited to show the outcome
 * (an inbox consumer, `asks/<agent>`, so an answer given while no process
 * ran is shown when the next starts).
 */

import { inboxScope } from "../agent.ts";
import { askPersonTool, watchAgentAsks } from "../ask-person.ts";
import type { AgentPlugin } from "../types.ts";

export * from "../ask-person.ts";

export interface AsksPluginOptions {
  /** The inbox tools' prefix, so the tool's texts name them right. */
  prefix?: string;
}

export function asks(o: AsksPluginOptions = {}): AgentPlugin {
  return {
    name: "asks",
    runs: true,
    setup(ctx) {
      let unwatch = () => {};
      return {
        run: ({ inbox }) => ({
          tools: [
            {
              tools: [
                askPersonTool(inbox, {
                  ...(o.prefix ? { prefix: o.prefix } : {}),
                  now: ctx.now,
                }),
              ],
              scope: inboxScope,
            },
          ],
        }),
        async start() {
          unwatch();
          unwatch = watchAgentAsks(ctx.inbox, ctx.agent);
        },
        async close() {
          unwatch();
        },
      };
    },
  };
}
