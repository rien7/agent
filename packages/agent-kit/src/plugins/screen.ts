/**
 * `screen({ judge, instructions })`: streams where nothing waits on the
 * agent are put to a judge before they cost a turn (`judgeScreen`). Its
 * budget counts in the plugin's storage, so a restart does not reset it.
 * `when` picks which of those streams are screened (default: all); the
 * rest keep the agent's own rule.
 */

import type { InboxItem } from "@rien7/agent-inbox";
import { type JudgeScreenOptions, judgeScreen } from "../screen.ts";
import type { AgentPlugin } from "../types.ts";

export * from "../screen.ts";

export interface ScreenPluginOptions extends Omit<JudgeScreenOptions, "store"> {
  /** Which streams nothing waits on are screened; default all. */
  when?: (item: InboxItem) => boolean;
}

export function screen(o: ScreenPluginOptions): AgentPlugin {
  const { when, ...judge } = o;
  return {
    name: "screen",
    runs: true,
    setup: (ctx) => ({
      screen: judgeScreen({ ...judge, store: ctx.kv() }),
      classify: (item) =>
        item.waitingUnread === 0 && (when?.(item) ?? true)
          ? "screen"
          : undefined,
    }),
  };
}
