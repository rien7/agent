/**
 * oar binding: tools as oar host tools, served over MCP (`serveMcpTools`).
 *
 * oar tells a handler only its abort signal, not which session called, so
 * the binding supplies the scope: a fixed one (one server per session), or a
 * function read at each call (one server shared by sessions, the host
 * knowing which turn is running). A call with no scope is denied.
 */

import type {
  HostTool,
  HostToolResult,
  ServedMcpTools,
} from "@botiverse/oar/mcp";
import { type Ask, type CallOptions, invoke, type ToolEvent } from "./call.ts";
import type { ToolPolicy } from "./policy.ts";
import { fail, resultText } from "./result.ts";
import type { Tool } from "./tool.ts";

export interface BindOptions<S> {
  scope: S | (() => S | null);
  policies?: readonly ToolPolicy<S>[];
  ask?: Ask<S>;
  onEvent?: (event: ToolEvent) => void;
}

/** MCP annotations from a tool's effect. */
export function annotations(
  tool: Tool<unknown>,
): NonNullable<HostTool["annotations"]> {
  return {
    ...(tool.title ? { title: tool.title } : {}),
    readOnlyHint: tool.effect === "read" && !tool.dispatches,
    destructiveHint: tool.effect === "destructive" || Boolean(tool.dispatches),
    idempotentHint: tool.idempotent === true,
    openWorldHint: tool.external === true || Boolean(tool.dispatches),
  };
}

export function toHostTools<S>(
  tools: readonly Tool<S>[],
  options: BindOptions<S>,
): HostTool[] {
  const scopeOf = (): S | null =>
    typeof options.scope === "function"
      ? (options.scope as () => S | null)()
      : options.scope;
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.input.json(),
    annotations: annotations(tool as Tool<unknown>),
    handler: async (input, { signal }): Promise<HostToolResult> => {
      const scope = scopeOf();
      if (scope === null) {
        const r = fail("denied", "no turn is running for this call");
        return {
          content: [{ type: "text", text: resultText(r) }],
          isError: true,
        };
      }
      const o: CallOptions<S> = {
        scope,
        signal,
        ...(options.policies ? { policies: options.policies } : {}),
        ...(options.ask ? { ask: options.ask } : {}),
        ...(options.onEvent ? { onEvent: options.onEvent } : {}),
      };
      const { result, text } = await invoke(tool, { ...input }, o);
      return result.ok
        ? text
        : { content: [{ type: "text", text }], isError: true };
    },
  }));
}

export interface ServeOptions<S> extends BindOptions<S> {
  /** The server name runtimes show and prefix tools with. */
  name: string;
  tools: readonly Tool<S>[];
  instructions?: string;
  /** `serveMcpTools` from `@botiverse/oar/mcp`; passed in so this module stays loadable without it. */
  serve: (options: {
    name: string;
    tools: readonly HostTool[];
    instructions?: string;
  }) => Promise<ServedMcpTools>;
}

export interface Served<S> {
  /** For `SessionOptions.mcpServers`. */
  server: ServedMcpTools["server"];
  setTools(tools: readonly Tool<S>[]): void;
  close(): Promise<void>;
}

export async function serveTools<S>(
  options: ServeOptions<S>,
): Promise<Served<S>> {
  const served = await options.serve({
    name: options.name,
    tools: toHostTools(options.tools, options),
    ...(options.instructions ? { instructions: options.instructions } : {}),
  });
  return {
    server: served.server,
    setTools: (tools) => served.setTools(toHostTools(tools, options)),
    close: () => served.close(),
  };
}
