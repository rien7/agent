/**
 * oar binding: a `Surface` from an oar runtime's declarations, the session
 * options for an opening plan, a session's compactions and context usage as
 * plain callbacks. Tools bind through `./tools.ts`.
 *
 * Types only come from oar (a peer dependency); every function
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
  InputImage,
  RawEvent,
  Runtime,
  Session,
  SessionCapabilityDeclaration,
  SessionOptions,
} from "@botiverse/oar";
import type {
  ContextHost,
  OpenRequest,
  Ownership,
  SessionSink,
} from "@rien7/agent-context";
import type {
  Observed,
  OpeningPlan,
  Surface,
  TraceEvent,
} from "@rien7/agent-context/core";
import { parsePlanFrame } from "@rien7/agent-context/core";
import { oarDefaults } from "./defaults.ts";

export interface SurfaceFromOarInput {
  runtime: Pick<Runtime, "resumedSessionOptions" | "mcpToolsListChanged">;
  /** `installedSessionCapabilities(runtime, installation)` from `@botiverse/oar/capabilities`. */
  declaration: SessionCapabilityDeclaration;
  /** Preferred opening option; the other is used when this one is refused. Default: oarDefaults.surface.prefer. */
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
  const prefer: "replace" | "append" =
    input.prefer ?? oarDefaults.surface.prefer;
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

/** The user's text with the packed turn context before it. `separator` default: oarDefaults.composeInput.separator. */
export function composeInput(
  context: string,
  text: string,
  separator: string = oarDefaults.composeInput.separator,
): string {
  return context === "" ? text : `${context}${separator}${text}`;
}

type Events = {
  /** The root session: a child session's records are not its own. */
  id?: string;
  events(observer: (event: Event) => void): () => void;
};

/** Whether an event is the root agent's of the root session `root` (any session's without it). */
const ofRoot = (
  e: { agentPath: readonly string[]; sessionId: string },
  root: string | undefined,
): boolean =>
  e.agentPath.length === 0 && (root === undefined || e.sessionId === root);

/** Completed compactions of the root session's context, as they end. Failed or aborted ones leave the context as it was. */
export function onCompaction(
  session: Events,
  listener: (event: { compactionId?: string }) => void,
): () => void {
  return session.events((event) => {
    if (event.kind !== "compaction_ended" || event.outcome !== "completed")
      return;
    if (!ofRoot(event, session.id)) return;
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

/**
 * Native tools that schedule the agent's own future work, by runtime id:
 * turned off when the host owns scheduling. Runtimes without such a tool
 * have no entry.
 */
export const SCHEDULE_TOOLS: Readonly<Record<string, readonly string[]>> = {
  claude: ["ScheduleWakeup", "CronCreate", "CronList", "CronDelete"],
};

/**
 * How a runtime is told all the tools of its own it is to have, by runtime
 * id: arguments of its process, given at every open and resume (it does not
 * keep them with the session). Only runtimes this was tried with: another is
 * not limited. The tools of MCP servers are not concerned.
 */
export const LIMIT_TOOLS: Readonly<
  Record<string, { flag: string; args(tools: readonly string[]): string[] }>
> = {
  // With `=`, as an empty argument of its own is easily lost.
  claude: { flag: "--tools", args: (tools) => [`--tools=${tools.join(",")}`] },
};

/**
 * Session options that leave a runtime these tools of its own, beside what
 * `base` has; null: it cannot be limited. A flag of the host's own in
 * `launchArgs` stays as it is. The user's own configuration (instructions,
 * memory, MCP servers) is left out as well, unless `base` says otherwise.
 */
export function limitTools(
  runtime: Pick<Runtime, "id">,
  declaration: SessionCapabilityDeclaration,
  tools: "none" | readonly string[],
  base: Pick<SessionOptions, "launchArgs" | "userConfiguration"> = {},
): Pick<SessionOptions, "launchArgs" | "userConfiguration"> | null {
  const limit = LIMIT_TOOLS[runtime.id];
  const refused = declaration.refusedSessionOptions ?? {};
  if (!limit || refused.launchArgs !== undefined) return null;
  const args = base.launchArgs ?? [];
  const has = args.some(
    (a) => a === limit.flag || a.startsWith(`${limit.flag}=`),
  );
  return {
    ...(has
      ? {}
      : {
          launchArgs: [...args, ...limit.args(tools === "none" ? [] : tools)],
        }),
    ...(base.userConfiguration === undefined &&
    refused.userConfiguration === undefined
      ? { userConfiguration: "exclude" as const }
      : {}),
  };
}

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

/** The root agent's event (of the root session `root`, when given) as a trace event, or null when it is not one. */
export function traceEvent(event: Event, root?: string): TraceEvent | null {
  if (!ofRoot(event, root)) return null;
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
export function planEvent(record: RawEvent, root?: string): TraceEvent | null {
  if (record.kind !== "frame" || !ofRoot(record, root)) return null;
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
  session: Pick<Session, "events" | "rawEvents"> & { id?: string },
  sink: SessionSink,
  onCacheTtl?: (ttl: "5m" | "1h") => void,
): () => void {
  const root = session.id;
  const offEvents = session.events((event) => {
    // A child session's records (its words, tools, compactions) are not this context's.
    if (!ofRoot(event, root)) return;
    const t = traceEvent(event, root);
    if (t) sink.record(t);
    if (event.kind === "compaction_ended" && event.outcome === "completed")
      sink.compacted();
    const ttl = cacheTtlOf(event);
    if (ttl && onCacheTtl) onCacheTtl(ttl);
  });
  const offRaw = session.rawEvents((record) => {
    const p = planEvent(record, root);
    if (p) sink.record(p);
  });
  return () => {
    offEvents();
    offRaw();
  };
}

/**
 * Whether a failed resume means that the session cannot be used any more, so
 * a new one takes its place (`ContextHost.gone`). Not when oar says the
 * runtime keeps it but will not open it now (`SessionUnavailableError`:
 * archived, or held by another controller), nor when it could not list the
 * sessions to check the working directory (`ResumeCwdError`,
 * `listing_unavailable`): the call fails and the next one tries again, and
 * the native conversation is kept. Every other failure means it, as a
 * session that cannot be resumed would otherwise stop the agent for good.
 * Errors are read by `name`, not class, so another copy of oar's are too.
 */
export function resumeGone(error: unknown): boolean {
  if (typeof error !== "object" || error === null) return true;
  const e = error as { name?: unknown; option?: unknown; reason?: unknown };
  if (e.name === "SessionUnavailableError") return false;
  if (
    e.name === "UnsupportedOptionError" &&
    e.option === "cwd" &&
    e.reason === "listing_unavailable"
  )
    return false;
  return true;
}

/** A message's text and images as a session takes them: images it takes none of go as their paths, after the text. */
export function inputOf(
  text: string,
  images: readonly InputImage[] | undefined,
  takes: boolean,
  say: (paths: readonly string[]) => string = oarDefaults.host.imagesText,
): { text: string; images?: readonly InputImage[] } {
  if (!images?.length) return { text };
  if (takes) return { text, images };
  const line = say(images.map((i) => i.path));
  return { text: text === "" ? line : `${text}\n\n${line}` };
}

type OpeningOption = "systemPrompt" | "appendSystemPrompt";
const OTHER: Record<OpeningOption, OpeningOption> = {
  systemPrompt: "appendSystemPrompt",
  appendSystemPrompt: "systemPrompt",
};

/**
 * The error, with `failure: "refused"` when the runtime refused an option
 * the session was to open with (`UnsupportedOptionError`): opened the same
 * way, it is refused again, so the run does not try it again as it is (see
 * agent-run's `refusedFailures`). Not when it could not list sessions to
 * check a working directory: that passes. Read by `name`, like `resumeGone`.
 */
export function asRefused(error: unknown): unknown {
  if (typeof error !== "object" || error === null) return error;
  const e = error as {
    name?: unknown;
    option?: unknown;
    reason?: unknown;
    failure?: unknown;
  };
  if (e.name !== "UnsupportedOptionError" || e.failure !== undefined)
    return error;
  if (e.option === "cwd" && e.reason === "listing_unavailable") return error;
  if (Object.isExtensible(error))
    Object.defineProperty(error, "failure", {
      value: "refused",
      enumerable: true,
    });
  return error;
}

/** The opening option an open was refused for, when it was one (`UnsupportedOptionError`). */
const refusedOpening = (
  error: unknown,
  options: SessionOptions,
): OpeningOption | null => {
  if (typeof error !== "object" || error === null) return null;
  const e = error as { name?: unknown; option?: unknown };
  if (e.name !== "UnsupportedOptionError") return null;
  return e.option === "systemPrompt" || e.option === "appendSystemPrompt"
    ? options[e.option] === undefined
      ? null
      : e.option
    : null;
};

/** How many input ids a session keeps, to tell which message a dropped one was. */
const INPUTS = 64;

export interface OarHostOptions {
  runtime: Runtime;
  installation: AvailableInstallation;
  declaration: SessionCapabilityDeclaration;
  /** The conversation's own session options (cwd, model, MCP servers…). */
  options(conversation: string): SessionOptions;
  /** See `surfaceFromOar`. Default: oarDefaults.surface.prefer. */
  prefer?: "replace" | "append";
  window?: number;
  /** Whether a failed resume means the session is gone (`ContextHost.gone`). Default: `resumeGone`. */
  gone?: (error: unknown) => boolean;
  /** Images as files, for a session that takes none. Default: oarDefaults.host.imagesText. */
  imagesText?: (paths: readonly string[]) => string;
}

/**
 * The engine's `ContextHost` over an oar runtime. Sessions live in this process.
 *
 * An open the runtime refuses for the opening's option (undeclared, as by a
 * version oar does not know) is tried once more with the other option
 * (`systemPrompt` for `appendSystemPrompt`, or back), when that one is not
 * refused, and every later open uses it: the opening still reaches the
 * model. Otherwise the open fails with the runtime's error.
 */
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
  interface Live {
    session: Session;
    off: () => void;
    ttl: "5m" | "1h" | null;
    /** The message being prompted, then which message each of its ids is (the newest `INPUTS`). */
    prompting: string | null;
    inputs: Map<string, string>;
  }
  const live = new Map<string, Live>();
  const remember = (entry: Live, id: string, messageId: string) => {
    entry.inputs.set(id, messageId);
    for (const old of [...entry.inputs.keys()].slice(0, -INPUTS))
      entry.inputs.delete(old);
  };

  // Opening options the runtime refused at an open, though not declared refused.
  const refusedAtOpen = new Set<OpeningOption>();
  const declared = input.declaration.refusedSessionOptions ?? {};
  const opening = (plan: OpeningPlan): Pick<SessionOptions, OpeningOption> => {
    const o = openingOptions(plan);
    const key = (Object.keys(o) as OpeningOption[])[0];
    if (!key || !refusedAtOpen.has(key)) return o;
    return { [OTHER[key]]: o[key] } as Pick<SessionOptions, OpeningOption>;
  };
  const open = async (options: SessionOptions) => {
    try {
      return await input.runtime.session(input.installation, options);
    } catch (e) {
      const key = refusedOpening(e, options);
      const other = key ? OTHER[key] : null;
      if (
        !key ||
        !other ||
        refusedAtOpen.has(other) ||
        declared[other] !== undefined
      )
        throw asRefused(e);
      refusedAtOpen.add(key);
      const { [key]: text, ...rest } = options;
      return await input.runtime
        .session(input.installation, {
          ...rest,
          [other]: text,
        } as SessionOptions)
        .catch((again: unknown) => {
          throw asRefused(again);
        });
    }
  };

  async function start(request: OpenRequest, resume?: string) {
    const base = input.options(request.conversation);
    const owned = ownedOptions(input.runtime, input.declaration, request.owns);
    const options: SessionOptions = {
      ...base,
      ...opening(request.opening),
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
    const session = await open(options);
    const entry: Live = {
      session,
      off: () => {},
      ttl: null,
      prompting: null,
      inputs: new Map(),
    };
    const offSink = connect(session, request.sink, (ttl) => {
      entry.ttl = ttl;
    });
    // An accepted input the runtime dropped after all never got to the model.
    const offInputs = session.events((e) => {
      if (!ofRoot(e, session.id)) return;
      if (e.kind === "turn_started" && entry.prompting !== null)
        remember(entry, e.requestId, entry.prompting);
      if (e.kind !== "input_dropped") return;
      const messageId =
        (e.inputId === undefined ? undefined : entry.inputs.get(e.inputId)) ??
        (e.requestId === undefined ? undefined : entry.inputs.get(e.requestId));
      if (messageId !== undefined) request.sink.withdrawn(messageId);
    });
    entry.off = () => {
      offSink();
      offInputs();
    };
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
    holds: (id) => live.has(id),
    gone: (_, error) => (input.gone ?? resumeGone)(error),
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
      const inputId = crypto.randomUUID();
      remember(entry, inputId, request.messageId);
      entry.prompting = request.messageId;
      const { text, images } = inputOf(
        request.text,
        request.images,
        entry.session.capabilities?.images !== false,
        input.imagesText,
      );
      const r = await entry.session
        .prompt(text, { inputId, ...(images ? { images } : {}) })
        .finally(() => {
          entry.prompting = null;
        });
      if (r.kind === "rejected")
        throw new Error(`prompt rejected (${r.code}): ${r.reason}`);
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
