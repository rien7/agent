/**
 * The context engine's `ContextHost` over pi's agent loop
 * (`@earendil-works/pi-agent-core`), in this process.
 *
 * A session is one pi `Agent`. pi keeps no transcript of its own, so the
 * host keeps each session's messages in `store` as they end: a session is
 * held while its `Agent` lives here, and one recorded in the store can be
 * resumed after a restart. With the default in-memory store a restart
 * loses them and the engine opens a new session instead. A session another
 * one replaced is forgotten when it is closed. A transcript cut off between
 * a tool call and its result is repaired as the session resumes
 * (`repairTranscript`), and `onError` is told.
 *
 * The opening replaces the system prompt (pi has none of its own). A new
 * opening on resume is appended as a system message, which pi applies at
 * once, so the earlier transcript (and the provider's cache of it) stays.
 * pi has no compaction: at an idle point the engine recycles a session whose
 * context nears the window (`window`), or that the provider refused as too
 * large (`input_too_large`), which counts as a full window.
 *
 * Each session keeps the events since its last send, so a driver that
 * binds after a turn has ended still sees it end.
 */

import { readFile } from "node:fs/promises";
import { extname } from "node:path";
import {
  Agent,
  type AgentEvent,
  type AgentMessage,
  type AgentTool,
  type StreamFn,
  type ThinkingLevel,
} from "@earendil-works/pi-agent-core";
import {
  type AssistantMessage,
  type ImageContent,
  isContextOverflow,
  type Model,
  type TextContent,
  type Usage,
} from "@earendil-works/pi-ai";
import type { ContextHost, OpenRequest } from "@rien7/agent-context";
import type {
  ImageInput,
  Observed,
  Surface,
  TraceEvent,
} from "@rien7/agent-context/core";
import type { DriverEvent, Tokens } from "@rien7/agent-run";
import { piDefaults } from "./defaults.ts";
import { repairTranscript } from "./transcript.ts";

/** What a session runs on: the model and how pi reaches it. */
export interface PiSessionOptions {
  // biome-ignore lint/suspicious/noExplicitAny: pi's models are typed by API
  model: Model<any>;
  thinkingLevel?: ThinkingLevel;
  /** How pi reaches the model (pi-ai's `createModels()` gives one; a test passes a faux one). */
  streamFn: StreamFn;
  /** A provider's key, read at each request. */
  getApiKey?: (
    provider: string,
  ) => Promise<string | undefined> | string | undefined;
}

/** Where sessions' messages are kept (a `ContextStore`, the kit's `kv`). */
export interface PiStore {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
}

export interface PiHostOptions {
  /** The conversation's session options. */
  options(conversation: string): PiSessionOptions;
  /** The tools a conversation's sessions get (they change through `setTools`). */
  tools(conversation: string): AgentTool[];
  store?: PiStore;
  now?: () => number;
  /** A transcript that could not be saved, or that was repaired as its session resumed (the run goes on). Default: piDefaults.host.onError. */
  onError?: (error: unknown) => void;
}

/** A session living in this process. */
export interface PiSession {
  readonly id: string;
  readonly conversation: string;
  readonly agent: Agent;
  /** Its events since the last send, then each one as it comes; returns the unsubscribe. */
  events(listener: (event: DriverEvent) => void): () => void;
}

interface Stored {
  conversation: string;
  messages: AgentMessage[];
}

const memoryStore = (): PiStore => {
  const data = new Map<string, unknown>();
  return {
    get: async (k) => structuredClone(data.get(k)),
    put: async (k, v) => {
      if (v === undefined) data.delete(k);
      else data.set(k, structuredClone(v));
    },
  };
};

const keyOf = (session: string) => `pi/session/${session}`;
/** The conversation's newest session: a closed one that is not it was replaced, and its transcript goes. */
const latestOf = (conversation: string) => `pi/latest/${conversation}`;

/** All input (cache reads and writes included), as the run counts it. */
const tokensOf = (u: Usage): Tokens => ({
  input: u.input + u.cacheRead + u.cacheWrite,
  output: u.output,
  ...(u.reasoning === undefined ? {} : { reasoning: u.reasoning }),
  cacheRead: u.cacheRead,
  cacheWrite: u.cacheWrite,
});

const add = (a: Tokens, b: Tokens): Tokens => ({
  input: a.input + b.input,
  output: a.output + b.output,
  ...(a.reasoning !== undefined || b.reasoning !== undefined
    ? { reasoning: (a.reasoning ?? 0) + (b.reasoning ?? 0) }
    : {}),
  cacheRead: (a.cacheRead ?? 0) + (b.cacheRead ?? 0),
  cacheWrite: (a.cacheWrite ?? 0) + (b.cacheWrite ?? 0),
});

const isAssistant = (m: AgentMessage | undefined): m is AssistantMessage =>
  (m as { role?: string } | undefined)?.role === "assistant";

/** A transcript's usage so far: the session's total carries over a resume. */
const usageIn = (messages: readonly AgentMessage[]): Tokens | null => {
  let total: Tokens | null = null;
  for (const m of messages)
    if (isAssistant(m) && m.usage) {
      const used = tokensOf(m.usage);
      total = total ? add(total, used) : used;
    }
  return total;
};

/** An image's media type: its own, else by its file's extension. */
const mediaTypeOf = (i: ImageInput): string =>
  i.mediaType ??
  piDefaults.userMessage.mediaTypes[extname(i.path).toLowerCase()] ??
  piDefaults.userMessage.mediaType;

/** The opening, as the system prompt's `opening` section (a later system message replaces it). */
const opened = (text: string, timestamp: number): AgentMessage => ({
  role: "system",
  content: "",
  sections: { opening: text },
  timestamp,
});

/** The opening a transcript ends up with. */
export function openingIn(messages: readonly AgentMessage[]): string | null {
  for (const m of [...messages].reverse()) {
    const sections = (
      m as { role?: string; sections?: Record<string, string | null> }
    ).sections;
    if (
      (m as { role?: string }).role === "system" &&
      sections &&
      "opening" in sections
    )
      return sections.opening ?? null;
  }
  return null;
}

/** How a pi run ended, from its last answer. A request the provider refused as larger than the context window fails as `input_too_large`. */
export function endOf(messages: readonly AgentMessage[]): DriverEvent {
  const last = [...messages].reverse().find(isAssistant);
  if (last?.stopReason === "aborted")
    return { kind: "turn_ended", outcome: "aborted" };
  if (last?.stopReason === "error")
    return {
      kind: "turn_ended",
      outcome: "failed",
      ...(isContextOverflow(last) ? { failure: "input_too_large" } : {}),
      ...(last.errorMessage ? { reason: last.errorMessage } : {}),
    };
  return { kind: "turn_ended", outcome: "completed" };
}

/** One answer of the model as the driver's `model` event: this call's own tokens, its time, how it ended, its output. */
export function modelCall(
  m: AssistantMessage,
  startedAt: number | null,
  endedAt: number,
): DriverEvent {
  const output = m.content
    .map((c) =>
      c.type === "text"
        ? c.text
        : c.type === "thinking"
          ? c.thinking
          : c.type === "toolCall"
            ? JSON.stringify({ tool: c.name, arguments: c.arguments })
            : "",
    )
    .filter((x) => x !== "")
    .join("\n");
  return {
    kind: "model",
    model: m.responseModel ?? m.model,
    provider: m.provider,
    tokens: tokensOf(m.usage),
    ...(startedAt === null
      ? {}
      : { startedAt, ms: Math.max(0, endedAt - startedAt) }),
    stop: m.stopReason,
    ...(m.errorMessage ? { error: m.errorMessage } : {}),
    ...(output ? { output } : {}),
  };
}

/** A pi event as a trace event for the engine, or null. */
export function traceOf(e: AgentEvent, at: string): TraceEvent | null {
  switch (e.type) {
    case "tool_execution_start":
      return {
        kind: "tool_started",
        at,
        callId: e.toolCallId,
        tool: e.toolName,
        ...(e.args === undefined ? {} : { input: JSON.stringify(e.args) }),
      };
    case "tool_execution_end":
      return {
        kind: "tool_ended",
        at,
        callId: e.toolCallId,
        failed: e.isError,
      };
    case "message_update":
      return e.assistantMessageEvent.type === "text_delta"
        ? { kind: "text", at, text: e.assistantMessageEvent.delta }
        : null;
    case "agent_end":
      return { kind: "turn_ended", at };
    default:
      return null;
  }
}

async function imagesOf(
  images: readonly ImageInput[] | undefined,
): Promise<ImageContent[]> {
  return Promise.all(
    (images ?? []).map(async (i) => ({
      type: "image" as const,
      data: (await readFile(i.path)).toString("base64"),
      mimeType: mediaTypeOf(i),
    })),
  );
}

/** A user message with text and images, for a prompt or a steer. An image without a media type gets one by its extension (piDefaults.userMessage). */
export async function userMessage(
  text: string,
  images: readonly ImageInput[] | undefined,
  now: number,
): Promise<AgentMessage> {
  const parts = await imagesOf(images);
  const content: string | (TextContent | ImageContent)[] = parts.length
    ? [{ type: "text", text }, ...parts]
    : text;
  return { role: "user", content, timestamp: now };
}

export function piHost(input: PiHostOptions): ContextHost & {
  /** The live session, for the driver and the adapter. */
  live(session: string): PiSession | undefined;
  /** The live sessions of a conversation. */
  sessionsOf(conversation: string): PiSession[];
} {
  const store = input.store ?? memoryStore();
  const now = input.now ?? Date.now;
  const onError = input.onError ?? piDefaults.host.onError;
  // Unique across processes: a store outlives the host that wrote it.
  const newId = () => `pi-${crypto.randomUUID()}`;

  const surface: Surface = {
    opening: { mode: "replace", refresh: "immediate" },
    toolChanges: "full",
  };

  interface Live extends PiSession {
    log: DriverEvent[];
    listeners: Set<(e: DriverEvent) => void>;
    usage: Tokens | null;
    tokens: number | null;
    /** A send is starting its run (reading images, say). */
    sending: boolean;
    emit(e: DriverEvent): void;
    off: () => void;
  }
  const live = new Map<string, Live>();

  async function start(
    request: OpenRequest,
    id: string,
    recorded: AgentMessage[],
  ): Promise<void> {
    const o = input.options(request.conversation);
    const { messages, answered, dropped } = repairTranscript(recorded);
    if (answered.length > 0 || dropped.length > 0) {
      const names = (xs: typeof answered) =>
        xs.map((x) => `${x.tool} (${x.callId})`).join(", ") || "none";
      onError(
        new Error(
          `the transcript of session ${id} was repaired: calls without a result: ${names(answered)}; results without a call: ${names(dropped)}`,
        ),
      );
    }
    const text =
      request.opening.kind === "option"
        ? request.opening.text
        : request.opening.block.text;
    const agent = new Agent({
      streamFn: o.streamFn,
      ...(o.getApiKey ? { getApiKey: o.getApiKey } : {}),
      initialState: {
        model: o.model,
        ...(o.thinkingLevel ? { thinkingLevel: o.thinkingLevel } : {}),
        tools: input.tools(request.conversation),
        messages: messages.length ? messages : [opened(text, now())],
      },
    });
    // A resumed session takes a new opening as a system message replacing its section, applied at once.
    if (messages.length && openingIn(messages) !== text)
      agent.state.messages = [...agent.state.messages, opened(text, now())];
    const s: Live = {
      id,
      conversation: request.conversation,
      agent,
      log: [],
      listeners: new Set(),
      usage: usageIn(messages),
      tokens: null,
      sending: false,
      emit: (e) => {
        s.log.push(e);
        for (const l of s.listeners) l(e);
      },
      off: () => {},
      events(listener) {
        for (const e of s.log) listener(e);
        s.listeners.add(listener);
        return () => s.listeners.delete(listener);
      },
    };
    const emit = s.emit;
    // A store that fails does not stop the run: it is told, and the next save tries again.
    const save = () =>
      store
        .put(keyOf(id), {
          conversation: request.conversation,
          messages: agent.state.messages,
        } satisfies Stored)
        .catch(onError);
    let callStart: number | null = null;
    s.off = agent.subscribe(async (e) => {
      const t = traceOf(e, new Date(now()).toISOString());
      if (t) request.sink.record(t);
      if (e.type === "message_start" && isAssistant(e.message))
        callStart = now();
      if (e.type === "message_end") {
        if (isAssistant(e.message)) {
          const used = tokensOf(e.message.usage);
          s.usage = s.usage ? add(s.usage, used) : used;
          // A call that failed says nothing of the context's size: it mostly reports no usage.
          const size = used.input + used.output;
          if (
            size > 0 &&
            e.message.stopReason !== "error" &&
            e.message.stopReason !== "aborted"
          )
            s.tokens = size;
          // Refused as too large: whatever was counted last, the window is full.
          else if (isContextOverflow(e.message))
            s.tokens = Math.max(
              s.tokens ?? 0,
              agent.state.model.contextWindow || 0,
            );
          emit(modelCall(e.message, callStart, now()));
          callStart = null;
          emit({ kind: "usage", tokens: s.usage, session: id });
        } else emit({ kind: "activity" });
        await save();
      } else if (e.type === "agent_end") {
        await save();
        emit(endOf(e.messages));
      } else if (e.type !== "agent_start") emit({ kind: "activity" });
    });
    live.set(id, s);
    await save();
  }

  async function stop(id: string) {
    const s = live.get(id);
    if (!s) return;
    live.delete(id);
    s.agent.abort();
    await s.agent.waitForIdle().catch(() => undefined);
    s.off();
    s.listeners.clear();
  }

  return {
    surface,
    live: (id) => live.get(id),
    sessionsOf: (c) => [...live.values()].filter((s) => s.conversation === c),
    holds: (id) => live.has(id),
    async open(request) {
      const id = newId();
      await start(request, id, []);
      await store.put(latestOf(request.conversation), id);
      return id;
    },
    async resume(request) {
      const held = live.get(request.session);
      const messages = held
        ? held.agent.state.messages
        : ((await store.get(keyOf(request.session))) as Stored | undefined)
            ?.messages;
      if (!messages) throw new Error(`no recorded session ${request.session}`);
      await stop(request.session);
      await start(request, request.session, [...messages]);
    },
    async send(request) {
      const s = live.get(request.session);
      if (!s) throw new Error(`no live session ${request.session}`);
      if (s.sending || s.agent.state.isStreaming)
        throw new Error(`session ${request.session} is already running`);
      s.sending = true;
      s.log = [];
      let message: AgentMessage;
      try {
        message = await userMessage(request.text, request.images, now());
      } finally {
        s.sending = false;
      }
      // The run goes on in the background; its end comes as an event.
      void s.agent.prompt(message).catch((e: unknown) => {
        const reason = e instanceof Error ? e.message : String(e);
        s.emit({ kind: "turn_ended", outcome: "failed", reason });
      });
    },
    async close(id) {
      const conversation =
        live.get(id)?.conversation ??
        ((await store.get(keyOf(id))) as Stored | undefined)?.conversation;
      await stop(id);
      if (
        conversation !== undefined &&
        (await store.get(latestOf(conversation))) !== id
      )
        await store.put(keyOf(id), undefined);
    },
    observed(id) {
      const s = live.get(id);
      if (!s) return {};
      const window = s.agent.state.model.contextWindow;
      const o: Observed = { cacheTtl: null };
      if (window) o.window = window;
      if (s.tokens !== null) o.tokens = s.tokens;
      return o;
    },
  };
}
