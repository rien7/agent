/**
 * A plugin with its tools renamed `<prefix><name>`: two plugins with the
 * same tool names, installed side by side. Descriptions are unchanged, so a
 * plugin whose texts name its own tools is better given its own `prefix`
 * option when it has one.
 */

import { renamed, type Tool } from "@rien7/agent-tools";
import type { AgentPlugin, ToolEntry } from "./types.ts";

export function withPrefix<P extends AgentPlugin>(
  plugin: P,
  prefix: string,
): P {
  // biome-ignore lint/suspicious/noExplicitAny: a set of any scope type
  const all = (tools: readonly Tool<any>[]) =>
    tools.map((t) => renamed(t, `${prefix}${t.name}`));
  const rename = (set: ToolEntry): ToolEntry => {
    if ("run" in set) return renamed(set, `${prefix}${set.name}`);
    const { tools } = set;
    return {
      ...set,
      tools: typeof tools === "function" ? () => all(tools()) : all(tools),
    };
  };
  return {
    ...plugin,
    async setup(ctx) {
      const parts = await plugin.setup(ctx);
      return parts.tools ? { ...parts, tools: parts.tools.map(rename) } : parts;
    },
  };
}
