/**
 * oar binding: tools as oar host tools, served over MCP (`serveMcpTools`).
 *
 * oar tells a handler only its abort signal, not which session called, so
 * the binding supplies the scope: a fixed one (one server per session), or a
 * function read at each call (one server shared by sessions, the host
 * knowing which turn is running). A call with no scope is denied.
 *
 * `hostTool` is the transport alone (schema, annotations, results with
 * image parts) for hosts that bind calls themselves, as the kit does.
 */

import type {
  HostTool,
  HostToolResult,
  ServedMcpTools,
} from "@botiverse/oar/mcp";
import type { Tool, ToolPolicy } from "@rien7/agent-tools";
import {
  type Ask,
  type CallOptions,
  type CallOutcome,
  fail,
  invoke,
  resultText,
  type Spill,
  type ToolEvent,
} from "@rien7/agent-tools";

export interface BindOptions<S> {
  scope: S | (() => S | null);
  policies?: readonly ToolPolicy<S>[];
  ask?: Ask<S>;
  onEvent?: (event: ToolEvent) => void;
  /** Where a result over its tool's `maxChars` is kept whole (`CallOptions.spill`). */
  spill?: Spill<S>;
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

/** One call as a transport sees it: input in, the outcome out. */
export type Caller = (
  input: Record<string, unknown>,
  options: { signal: AbortSignal },
) => Promise<CallOutcome>;

/** What a model reads for an outcome, as MCP content: text, then any image parts; failures are `isError`. */
export function hostResult(outcome: CallOutcome): HostToolResult {
  const { result, text } = outcome;
  if (!result.ok) return { content: [{ type: "text", text }], isError: true };
  if (!result.parts?.length) return text;
  return {
    content: [
      { type: "text", text },
      ...result.parts.map((p) => ({
        type: "image" as const,
        data: p.data,
        mimeType: p.mediaType,
      })),
    ],
  };
}

/**
 * Transport only: a tool's name, description, schema and annotations, run
 * by `call`. Whatever binds the call (scope, policies, asking, events) is
 * the caller's; `toHostTools` is the plain binding.
 */
export function hostTool(tool: Tool<unknown>, call: Caller): HostTool {
  return {
    name: tool.name,
    description: tool.description,
    inputSchema: tool.input.json(),
    annotations: annotations(tool),
    handler: async (input, { signal }) =>
      hostResult(await call({ ...input }, { signal })),
  };
}

/** Tools bound to a scope (or a scope getter: null fails the call `denied`), policies, asking and events. */
export function toHostTools<S>(
  tools: readonly Tool<S>[],
  options: BindOptions<S>,
): HostTool[] {
  const scopeOf = (): S | null =>
    typeof options.scope === "function"
      ? (options.scope as () => S | null)()
      : options.scope;
  return tools.map((tool) =>
    hostTool(tool as Tool<unknown>, async (input, { signal }) => {
      const scope = scopeOf();
      if (scope === null) {
        const result = fail("denied", "no turn is running for this call");
        return { result, text: resultText(result) };
      }
      const o: CallOptions<S> = {
        scope,
        signal,
        ...(options.policies ? { policies: options.policies } : {}),
        ...(options.ask ? { ask: options.ask } : {}),
        ...(options.onEvent ? { onEvent: options.onEvent } : {}),
        ...(options.spill ? { spill: options.spill } : {}),
      };
      return invoke(tool, input, o);
    }),
  );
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
