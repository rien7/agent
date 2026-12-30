/**
 * A plugin with its tools renamed `<prefix><name>`: two plugins with the
 * same tool names, installed side by side. Descriptions are unchanged, so a
 * plugin whose texts name its own tools is better given its own `prefix`
 * option when it has one. What it says of its tools by name (`ToolSet.mounts`)
 * and its tool policies go on with its own names. Another's tool is to them
 * what the agent calls it, and `other:<name>` where that is a name of its own.
 */

import {
  type CallInfo,
  renamed,
  type Tool,
  type ToolPolicy,
} from "@rien7/agent-tools";
import { kitDefaults } from "./defaults.ts";
import type {
  AgentPlugin,
  PluginParts,
  ToolEntry,
  ToolSet,
  TurnScope,
} from "./types.ts";

export function withPrefix<P extends AgentPlugin>(
  plugin: P,
  prefix: string,
): P {
  return {
    ...plugin,
    async setup(ctx) {
      const parts = await plugin.setup(ctx);
      /** The plugin's own name for each it gave, by the agent's. */
      const names = new Map<string, string>();
      const own = (name: string) => names.get(name) ?? name;
      /**
       * A tool's name as the plugin's policies see it. Another's that is
       * called as one of its own is, is not that one.
       */
      const seen = (name: string) =>
        names.get(name) ??
        ([...names.values()].includes(name) ? `other:${name}` : name);
      const rename = <S>(t: Tool<S>) => {
        const name = `${prefix}${t.name}`;
        names.set(name, t.name);
        return renamed(t, name);
      };
      const mountsOf = ({
        has,
        ...rest
      }: NonNullable<ToolSet["mounts"]>): NonNullable<ToolSet["mounts"]> => ({
        ...rest,
        ...(has ? { has: (tool, mount) => has(own(tool), mount) } : {}),
      });
      const entry = (set: ToolEntry): ToolEntry => {
        if ("run" in set) return rename(set);
        const { tools, mounts } = set;
        return {
          ...set,
          // It may change with the tools there are.
          get exposure() {
            return set.exposure ?? kitDefaults.toolSet.exposure;
          },
          tools:
            typeof tools === "function"
              ? () => tools().map(rename)
              : tools.map(rename),
          ...(mounts ? { mounts: mountsOf(mounts) } : {}),
        };
      };
      const policy = (p: ToolPolicy<TurnScope>): ToolPolicy<TurnScope> => {
        const as = (call: CallInfo, tool: Tool<TurnScope>) =>
          [
            { ...call, tool: seen(call.tool) },
            { ...tool, name: seen(tool.name) },
          ] as const;
        return {
          id: p.id,
          before: (call, tool, scope) =>
            p.before?.(...as(call, tool), scope) ?? { allow: true },
          after: (call, tool, scope, result) =>
            p.after?.(...as(call, tool), scope, result),
        };
      };
      const prefixed = <T extends Pick<PluginParts, "tools" | "toolPolicies">>(
        of: T,
      ): T => ({
        ...of,
        ...(of.tools ? { tools: of.tools.map(entry) } : {}),
        ...(of.toolPolicies
          ? { toolPolicies: of.toolPolicies.map(policy) }
          : {}),
      });
      const { run } = parts;
      return {
        ...prefixed(parts),
        ...(run
          ? {
              async run(r) {
                const own = await run(r);
                return own && prefixed(own);
              },
            }
          : {}),
      };
    },
  };
}
