/**
 * oar binding: a `Surface` from an oar runtime's declarations, the session
 * options for an opening plan, a session's compactions and context usage as
 * plain callbacks, and tool definitions as oar host tools.
 *
 * Types only come from oar (an optional peer dependency); every function
 * takes the few members it reads, so tests and other hosts can pass plain
 * objects. Declarations are read, never runtime names, except in
 * `SCHEDULE_TOOLS` and `MEMORY_ENV`: which native tools schedule work, and
 * how to turn off a native memory oar has no option for, are not declared.
 *
 * `oarHost` puts it together as the engine's `ContextHost`.
 */

import type {
  AvailableInstallation,
  ContextUsage,
  Event,
  HostTool,
  HostToolResult,
  RawEvent,
  Runtime,
  Session,
  SessionCapabilityDeclaration,
  SessionOptions,
} from "@botiverse/oar";
import { parsePlanFrame } from "./core/plan.ts";
import type { Observed, OpeningPlan, Surface } from "./core/surface.ts";
import type { TraceEvent } from "./core/trace.ts";
import type {
  ContextHost,
  OpenRequest,
  Ownership,
  SessionSink,
} from "./engine.ts";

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

/**
 * Native tools that schedule the agent's own future work, by runtime id:
 * turned off when the host owns scheduling. Runtimes without such a tool
 * have no entry.
 */
export const SCHEDULE_TOOLS: Readonly<Record<string, readonly string[]>> = {
  claude: ["ScheduleWakeup", "CronCreate", "CronList", "CronDelete"],
};

/**
 * Environment that turns off a runtime's background memory where oar's
 * `nativeMemoryDefault` is refused, by runtime id.
 */
export const MEMORY_ENV: Readonly<
  Record<string, Readonly<Record<string, string>>>
> = {
  claude: { CLAUDE_CODE_DISABLE_AUTO_MEMORY: "1" },
};

/**
 * Session options that turn off what the host owns: oar's own option where
 * the runtime takes it, else the runtime's known switch. A refused option is
 * left out. `env` is to be merged over the host's own.
 */
export function ownedOptions(
  runtime: Pick<Runtime, "id">,
  declaration: SessionCapabilityDeclaration,
  owns: Ownership,
): Pick<SessionOptions, "nativeMemoryDefault" | "disallowedTools" | "env"> {
  const refused = declaration.refusedSessionOptions ?? {};
  const out: {
    nativeMemoryDefault?: "off";
    disallowedTools?: string[];
    env?: Record<string, string>;
  } = {};
  if (owns.memory) {
    const env = MEMORY_ENV[runtime.id];
    if (refused.nativeMemoryDefault === undefined)
      out.nativeMemoryDefault = "off";
    else if (env && refused.env === undefined) out.env = { ...env };
  }
  const tools = owns.schedule ? (SCHEDULE_TOOLS[runtime.id] ?? []) : [];
  if (tools.length > 0 && refused.disallowedTools === undefined)
    out.disallowedTools = [...tools];
  return out;
}

const iso = (ms: number) => new Date(ms).toISOString();

/** The root agent's event as a trace event, or null when it is not one. */
export function traceEvent(event: Event): TraceEvent | null {
  if (event.agentPath.length > 0) return null;
  const at = iso(event.receivedAt);
  switch (event.kind) {
    case "tool_call_started":
      return {
        kind: "tool_started",
        at,
        callId: event.callId,
        tool: event.toolName ?? event.tool,
        ...(event.input === undefined ? {} : { input: event.input }),
      };
    case "tool_call_input":
      return {
        kind: "tool_input",
        at,
        callId: event.callId,
        input: event.input,
      };
    case "tool_call_ended":
      return {
        kind: "tool_ended",
        at,
        callId: event.callId,
        failed:
          event.result === "failed" ||
          (typeof event.exitCode === "number" && event.exitCode !== 0),
      };
    case "text_delta":
      return { kind: "text", at, text: event.text };
    case "turn_ended":
      return { kind: "turn_ended", at };
    default:
      return null;
  }
}

/** A plan the runtime reported in a frame of its own (not a tool call), as a trace event. */
export function planEvent(record: RawEvent): TraceEvent | null {
  if (record.kind !== "frame" || record.agentPath.length > 0) return null;
  const steps = parsePlanFrame(record.body.type, record.body.native);
  return steps ? { kind: "plan", at: iso(record.receivedAt), steps } : null;
}

/** The cache retention a usage event reports writing at. */
function cacheTtlOf(event: Event): "5m" | "1h" | null {
  if (event.kind !== "usage") return null;
  const by = event.usage.cacheWriteByTtl;
  if (!by) return null;
  if ((by["1h"] ?? 0) > 0) return "1h";
  if ((by["5m"] ?? 0) > 0) return "5m";
  return null;
}

/** Feed a session's events into an engine sink; returns the unsubscribe. */
export function connect(
  session: Pick<Session, "events" | "rawEvents">,
  sink: SessionSink,
  onCacheTtl?: (ttl: "5m" | "1h") => void,
): () => void {
  const offEvents = session.events((event) => {
    const t = traceEvent(event);
    if (t) sink.record(t);
    if (
      event.kind === "compaction_ended" &&
      event.outcome === "completed" &&
      event.agentPath.length === 0
    )
      sink.compacted();
    const ttl = cacheTtlOf(event);
    if (ttl && onCacheTtl) onCacheTtl(ttl);
  });
  const offRaw = session.rawEvents((record) => {
    const p = planEvent(record);
    if (p) sink.record(p);
  });
  return () => {
    offEvents();
    offRaw();
  };
}

export interface OarHostOptions {
  runtime: Runtime;
  installation: AvailableInstallation;
  declaration: SessionCapabilityDeclaration;
  /** The conversation's own session options (cwd, model, MCP servers…). */
  options(conversation: string): SessionOptions;
  /** See `surfaceFromOar`. */
  prefer?: "replace" | "append";
  window?: number;
}

/** The engine's `ContextHost` over an oar runtime. Sessions live in this process. */
export function oarHost(input: OarHostOptions): ContextHost & {
  /** The live oar session, for the host's own use (tools, approvals, views). */
  live(session: string): Session | undefined;
} {
  const surface = surfaceFromOar({
    runtime: input.runtime,
    declaration: input.declaration,
    ...(input.prefer ? { prefer: input.prefer } : {}),
    ...(input.window === undefined ? {} : { window: input.window }),
  });
  const live = new Map<
    string,
    { session: Session; off: () => void; ttl: "5m" | "1h" | null }
  >();

  async function start(request: OpenRequest, resume?: string) {
    const base = input.options(request.conversation);
    const owned = ownedOptions(input.runtime, input.declaration, request.owns);
    const options: SessionOptions = {
      ...base,
      ...openingOptions(request.opening),
      ...owned,
      ...(owned.env ? { env: { ...base.env, ...owned.env } } : {}),
      ...(owned.disallowedTools
        ? {
            disallowedTools: [
              ...(base.disallowedTools ?? []),
              ...owned.disallowedTools,
            ],
          }
        : {}),
      ...(resume === undefined ? {} : { resume }),
    };
    const session = await input.runtime.session(input.installation, options);
    const entry = { session, off: () => {}, ttl: null as "5m" | "1h" | null };
    entry.off = connect(session, request.sink, (ttl) => {
      entry.ttl = ttl;
    });
    live.set(session.id, entry);
    return session.id;
  }

  async function stop(id: string) {
    const entry = live.get(id);
    if (!entry) return;
    live.delete(id);
    entry.off();
    await entry.session.dispose();
  }

  const host: ContextHost & { live(session: string): Session | undefined } = {
    surface,
    live: (id) => live.get(id)?.session,
    open: (request) => start(request),
    resume: async (request) => {
      await stop(request.session);
      const id = await start(request, request.session);
      if (id !== request.session)
        throw new Error(`resume opened ${id}, not ${request.session}`);
    },
    send: async (request) => {
      const entry = live.get(request.session);
      if (!entry) throw new Error(`no live session ${request.session}`);
      await entry.session.prompt(request.text);
    },
    close: stop,
    observed: (id) => {
      const entry = live.get(id);
      if (!entry) return {};
      return { ...observe(entry.session), cacheTtl: entry.ttl };
    },
  };
  if (surface.manualCompaction)
    host.compact = async (id) => {
      await live.get(id)?.session.compact?.();
    };
  return host;
}
