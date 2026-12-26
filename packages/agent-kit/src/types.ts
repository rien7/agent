/**
 * The kit's ports: how a runtime is attached, and what a plugin adds.
 *
 * An agent is a member of inbox streams with one run. Everything else is a
 * plugin or an adapter: what it remembers, what it can do, who it hands work
 * to, which runtime it runs on, where state is kept. Nothing here knows a
 * product shape (one chat, a team, a crew): that is which streams exist and
 * which plugins are installed.
 */

import type {
  ContextEngine,
  ContextHost,
  ContextStore,
  Ownership,
} from "@rien7/agent-context";
import type { ContextSource, Resolver } from "@rien7/agent-context/core";
import type { Inbox, InboxItem } from "@rien7/agent-inbox";
import type { Driver, TurnPolicy, WakeClass } from "@rien7/agent-run";
import type { CallOutcome, Tool } from "@rien7/agent-tools";

/** The one scope every plugin's tools are derived from: the turn running now. */
export interface TurnScope {
  /** The agent's member id (its inbox reader). */
  agent: string;
  /** Its context conversation. */
  conversation: string;
  turn: string;
  /** The stream the turn is about (the default target). */
  stream?: string;
}

/** Tools of one scope type, with how that scope comes from the turn. */
export interface ToolSet<S = unknown> {
  // biome-ignore lint/suspicious/noExplicitAny: a set of any scope type
  tools: readonly Tool<any>[];
  scope(turn: TurnScope): S | null;
}

export function toolSet<S>(
  tools: readonly Tool<S>[],
  scope: (turn: TurnScope) => S | null,
): ToolSet<S> {
  return { tools, scope };
}

/** A tool ready to bind: its scope comes from the current turn (null between turns). */
export interface BoundTool {
  tool: Tool<unknown>;
  scope(): unknown | null;
}

/** A runtime, attached to one conversation. */
export interface Attached {
  /** The context host for the conversation's sessions. */
  host: ContextHost;
  /** The driver over those sessions, once the engine exists. */
  driver(engine: ContextEngine): Driver;
  /** The tools its sessions get (set once the engine's own tools are known; may be set again). */
  setTools(tools: readonly BoundTool[]): Promise<void>;
  /** Close its sessions and whatever serves its tools. */
  close(): Promise<void>;
}

/**
 * What the assembler knows about a conversation when it attaches it: a
 * worker's task and profile, and whatever a profile adds (`session` for the
 * oar adapter's session options, say). Adapters read what they understand.
 */
export type AttachMeta = Readonly<Record<string, unknown>>;

/** How agents reach a runtime (oar, a scripted one, your own). */
export interface RuntimeAdapter {
  attach(conversation: string, meta?: AttachMeta): Attached | Promise<Attached>;
}

/** What a plugin gets: the agent it is installed in, and ways to build more. */
export interface PluginContext {
  agent: string;
  conversation: string;
  inbox: Inbox;
  runtime: RuntimeAdapter;
  now(): Date;
  /** The turn running now, null between turns. */
  turn(): TurnScope | null;
  /** Build another participant on the same runtime (a worker, say). */
  assemble(spec: AssembleSpec): Promise<Assembled>;
}

/** What a plugin adds. Every part is optional. */
export interface PluginParts {
  sources?: readonly ContextSource[];
  tools?: readonly ToolSet[];
  /** Refs these resolve become readable through recall. */
  resolvers?: readonly Resolver[];
  /** Capabilities the host takes from the runtime. */
  owns?: Ownership;
  /** Wake an inbox item as this class; undefined: ask the next plugin, then the default. */
  classify?(item: InboxItem): WakeClass | undefined;
  /** Turn policies, before the defaults (the first answer wins). */
  policies?: readonly TurnPolicy[];
  start?(): Promise<void>;
  close?(): Promise<void>;
}

export interface AgentPlugin {
  name: string;
  setup(ctx: PluginContext): PluginParts | Promise<PluginParts>;
}

/** One participant's parts without its run (`createAgent` adds the run; a crew runs workers itself). */
export interface AssembleSpec {
  agent: string;
  conversation: string;
  /** Its own runtime; default the kit's. */
  runtime?: RuntimeAdapter;
  /** Passed to the runtime when it is attached. */
  meta?: AttachMeta;
  plugins?: readonly AgentPlugin[];
  /** The turn running now, for tool scopes. */
  turn(): TurnScope | null;
  /** Streams the turn is about (for the inbox source). */
  focus?(): readonly string[];
  /** A stream whose new messages are the turns' own text. */
  chat?: string;
  /** The inbox tools; false: none; default: all, unprefixed. */
  inboxTools?: false | { prefix?: string };
  /** Recall over the agent's streams and plugins' resolvers; default true. */
  recall?: boolean;
  /** The runtime trace as opening context; default true. */
  trace?: boolean;
  contextStore?: ContextStore;
}

export interface Assembled {
  engine: ContextEngine;
  driver: Driver;
  /** The inbox source: what it showed is committed when a turn starts. */
  source: { commit(conversation: string): Promise<void> };
  tools: readonly BoundTool[];
  classify(item: InboxItem): WakeClass | undefined;
  policies: readonly TurnPolicy[];
  /** Call a tool as the current turn. */
  call(name: string, input: unknown): Promise<CallOutcome>;
  start(): Promise<void>;
  close(): Promise<void>;
}
