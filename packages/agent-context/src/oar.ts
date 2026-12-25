/**
 * oar binding: a `Surface` from an oar runtime's declarations, the session
 * options for an opening plan, a session's compactions and context usage as
 * plain callbacks, and tool definitions as oar host tools.
 *
 * Types only come from oar (an optional peer dependency); every function
 * takes the few members it reads, so tests and other hosts can pass plain
 * objects. Declarations are read, never runtime names.
 */

import type {
  ContextUsage,
  Event,
  HostTool,
  HostToolResult,
  Runtime,
  SessionCapabilityDeclaration,
  SessionOptions,
} from "@botiverse/oar";
import type { Observed, OpeningPlan, Surface } from "./core/surface.ts";

export interface SurfaceFromOarInput {
  runtime: Pick<Runtime, "resumedSessionOptions" | "mcpToolsListChanged">;
  /** `installedSessionCapabilities(runtime, installation)` from `@botiverse/oar/capabilities`. */
  declaration: SessionCapabilityDeclaration;
  /** Preferred opening option; the other is used when this one is refused. Default "append". */
  prefer?: "replace" | "append";
  /** The model's window, when the host knows it before the first turn. */
  window?: number;
}

const OPTION = {
  replace: "systemPrompt",
  append: "appendSystemPrompt",
} as const;

export function surfaceFromOar(input: SurfaceFromOarInput): Surface {
  const refused = input.declaration.refusedSessionOptions ?? {};
  const prefer: "replace" | "append" = input.prefer ?? "append";
  const order: ("replace" | "append")[] =
    prefer === "append" ? ["append", "replace"] : ["replace", "append"];
  const mode = order.find((m) => refused[OPTION[m]] === undefined);
  const surface: Surface = {};
  if (mode) {
    const refresh =
      input.runtime.resumedSessionOptions?.[OPTION[mode]]?.provided;
    surface.opening = refresh ? { mode, refresh } : { mode };
  }
  if (input.runtime.mcpToolsListChanged)
    surface.toolChanges = input.runtime.mcpToolsListChanged;
  if (input.declaration.manualCompaction?.kind === "supported")
    surface.manualCompaction = true;
  if (input.declaration.compactionEvents?.ended)
    surface.compactionEvents = true;
  if (input.window !== undefined) surface.window = input.window;
  return surface;
}

/** The session options that carry an opening plan (none for a first-message plan). */
export function openingOptions(
  plan: OpeningPlan,
): Pick<SessionOptions, "systemPrompt" | "appendSystemPrompt"> {
  if (plan.kind !== "option") return {};
  return plan.mode === "replace"
    ? { systemPrompt: plan.text }
    : { appendSystemPrompt: plan.text };
}

/** The user's text with the packed turn context before it. */
export function composeInput(
  context: string,
  text: string,
  separator = "\n\n",
): string {
  return context === "" ? text : `${context}${separator}${text}`;
}

type Events = { events(observer: (event: Event) => void): () => void };

/** Completed compactions, as they end. Failed or aborted ones leave the context as it was. */
export function onCompaction(
  session: Events,
  listener: (event: { compactionId?: string }) => void,
): () => void {
  return session.events((event) => {
    if (event.kind !== "compaction_ended" || event.outcome !== "completed")
      return;
    listener(
      event.compactionId === undefined
        ? {}
        : { compactionId: event.compactionId },
    );
  });
}

/** What the runtime has reported about the context, for budgets and calibration. */
export function observe(session: {
  contextUsage(): { value: ContextUsage | null };
}): Observed {
  const usage = session.contextUsage().value;
  return {
    window: usage?.contextWindow ?? null,
    tokens: usage?.tokens ?? null,
  };
}

/** A tool definition in the shape this repo's packages export (`@rien7/agent-memory` tools, say). */
export interface ToolLike<C> {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  call(
    args: Record<string, unknown>,
    context: C,
  ): Promise<
    | { ok: true; value: unknown }
    | { ok: false; error: string; detail?: unknown }
  >;
}

/**
 * Tool definitions as oar host tools for `serveMcpTools`. `context` gives the
 * per-call context (the turn's attribution, say). Results are JSON text; a
 * failed result is an error the model sees.
 */
export function hostTools<C>(
  tools: readonly ToolLike<C>[],
  context: () => C,
): HostTool[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    inputSchema: tool.inputSchema,
    handler: async (input): Promise<HostToolResult> => {
      const result = await tool.call({ ...input }, context());
      if (result.ok)
        return typeof result.value === "string"
          ? result.value
          : JSON.stringify(result.value);
      return {
        content: [
          {
            type: "text",
            text: JSON.stringify({
              error: result.error,
              ...(result.detail === undefined ? {} : { detail: result.detail }),
            }),
          },
        ],
        isError: true,
      };
    },
  }));
}
