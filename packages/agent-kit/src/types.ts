/**
 * The kit's ports: how a runtime is attached, and what a plugin adds.
 *
 * An agent is a member of inbox streams with one run. Everything else is a
 * capability or an adapter: what it remembers, what it can do, who it hands
 * work to, which runtime it runs on, where state is kept. Nothing here knows
 * a product shape (one chat, a team, a crew): that is which streams exist
 * and which capabilities are given.
 *
 * Capabilities (`Capabilities`: tools, MCP servers, context sources…) come
 * from the host directly (`createAgent({ tools, … })`, a crew profile) or
 * from plugins. A plugin is a named bundle of them with code of its own
 * (`setup(ctx)`, hooks, lifecycle); a tool or a source needs no plugin.
 */

import type {
  ContextEngine,
  ContextHost,
  ContextOptions,
  ContextStore,
  Ownership,
} from "@rien7/agent-context";
import type { ContextSource, Resolver, Trace } from "@rien7/agent-context/core";
import type {
  AppendInput,
  Binding,
  EntryBody,
  Inbox,
  InboxEvent,
  InboxFiles,
  InboxItem,
  InboxText,
  InboxToolsOptions,
  PortHooks,
  ReadSpan,
  Stream,
} from "@rien7/agent-inbox";
import type { Bridge, BridgeLink } from "@rien7/agent-inbox/bridges";
import type {
  CancelOptions,
  Driver,
  Run,
  RunEvent,
  RunOptions,
  Screen,
  TurnPolicy,
  WakeClass,
} from "@rien7/agent-run";
import type {
  Attrs,
  BlobRef,
  ContentLevel,
  SpanRef,
  SpanStatus,
} from "@rien7/agent-telemetry";
import type {
  AskAnswer,
  CallInfo,
  CallOutcome,
  Effect,
  Tool,
  ToolDomainInfo,
  ToolEvent,
  ToolPolicy,
} from "@rien7/agent-tools";
import type { PartsActivity, PartsEvent } from "./activity.ts";
import type { WorkWatch } from "./activity-watch.ts";
import type { Agent, AgentOptions, KitOptions } from "./agent.ts";
import type {
  PartActions,
  PartFacts,
  PluginAbout,
  PluginStatus,
} from "./plugin-status.ts";
import type { SkillUse } from "./skill-use.ts";
import type {
  SkillInput,
  SkillInvocation,
  SkillMeta,
  SkillSource,
} from "./skills.ts";

/** The one scope every plugin's tools are derived from: the turn running now. */
export interface TurnScope {
  /** The agent's member id (its inbox reader). */
  agent: string;
  /** Its context conversation. */
  conversation: string;
  turn: string;
  /** The stream the turn is about (the default target). */
  stream?: string;
  /** The entries the turn was given, per stream (`Turn.read` in `@rien7/agent/run`). */
  read?: readonly ReadSpan[];
  /**
   * The mount point this call is for (`MountPoint.id`), of a tool used by
   * mount point (`Mounts`). Of the call, not the turn: absent in any other
   * call, and between calls.
   */
  mount?: string;
  /** The agent's run whose turn it is (`AgentOptions.runs`). Absent: the main one. */
  run?: string;
}

/** A place of the host's that plugins are used at. */
export interface MountPoint {
  /** Opaque: what is stored and what `TurnScope.mount` says. */
  id: string;
  /** What the model calls it, no two the same. Default: the id. */
  name?: string;
  /** Closed: its plugins stay as they are, and no call can be for it. */
  open: boolean;
  /** The plugins used at it, by name; `host`: the host's own tools. */
  plugins: readonly string[];
}

/**
 * The mount points of an agent (`AgentOptions.mounts`), and which plugins
 * are used by them. A tool of such a plugin has one more parameter, which
 * says the mount point a call is for; with only one it may be left out, and
 * with none the tool cannot be used. How a set takes part is its `mounts`.
 */
export interface Mounts {
  /** As they are now: read at every turn and every call. `run`: whose (`AgentOptions.runs`); null: the main one's. */
  points(run: string | null): readonly MountPoint[];
  /**
   * The plugins used by mount point (`host`: the host's own tools). One that
   * no point has cannot be used; one that is not here is used as without
   * mount points, whatever the points say.
   */
  plugins: readonly string[];
  /** The parameter's name. A tool that has one of that name gets `at_<param>`. Default: kitDefaults.mounts.param. */
  param?: string;
  /** What the parameter says of itself. Default: kitDefaults.mounts.about(param). */
  about?: string;
}

/** A plugin's own mount points (`PluginContext.mounts`). */
export interface PluginMounts {
  /** `Mounts.param`. */
  param: string;
  /** `Mounts.about`, or its default. */
  about: string;
  /** Those it is at, open or not, as last read: with several runs open, those of any of them, open where one has it open. */
  points(): readonly MountPoint[];
  /** What the model calls one; its id where there is no such one now. */
  name(id: string): string;
  /** Called when they are not what they were, and at `Agent.mountsChanged`, which waits for what it returns. */
  onChange(fn: () => void | Promise<void>): () => void;
}

/**
 * Tools of one scope type, with how that scope comes from the turn. A set
 * marked `discover` is not carried by every session: it is found through
 * the catalog tools (open a domain, search, describe, call). `tools` may be a function
 * when the set changes (call `ctx.toolsChanged()` after it does).
 */
export interface ToolSet<S = unknown> {
  // biome-ignore lint/suspicious/noExplicitAny: a set of any scope type
  tools: readonly Tool<any>[] | (() => readonly Tool<any>[]);
  /** Null: not available in this turn (the call is denied). */
  scope(turn: TurnScope): S | null;
  /** Default: kitDefaults.toolSet.exposure. */
  exposure?: "always" | "discover";
  /**
   * Of a `discover` set: the domain its tools are listed and opened under.
   * Sets of the same name are one. Default: the plugin's name and
   * `about.description` (`host` for the host's own).
   */
  domain?: { name: string; about?: string };
  /**
   * Of a `discover` set: how to use its tools, given when its domain is
   * opened and not before (`ToolDomain.instructions`; those of several sets
   * one after the other). Read when the tools are (`ctx.toolsChanged()`). An
   * `always` set's are not given: they belong in `PluginParts.instructions`.
   */
  instructions?: string | (() => string | undefined);
  /** Of a plugin used by mount point (`Mounts`): how its tools take part. */
  mounts?: {
    /**
     * - `one`: each call is for one mount point, `turn.mount` in `scope`,
     *   which finds what is that one's.
     * - `label`: a call may name one (`turn.mount`), and the tool can be used
     *   without any: for records that say which they belong to.
     * - `none`: these tools have nothing to do with them.
     *
     * Default: `one`.
     */
    as?: "one" | "label" | "none";
    /** Whether a mount point the plugin is at has this tool now. Default: each has all. */
    has?(tool: string, mount: string): boolean;
  };
}

/** A domain of tools a session does not carry, as it is told of it. */
export interface DomainInfo extends ToolDomainInfo {
  /** Of tools used by mount point: the names of those they can be called for now. */
  mounts?: readonly string[];
}

/** A tool set, or one tool on the turn's own scope. */
// biome-ignore lint/suspicious/noExplicitAny: a set of any scope type
export type ToolEntry = ToolSet<any> | Tool<TurnScope>;

export function toolSet<S>(
  tools: readonly Tool<S>[] | (() => readonly Tool<S>[]),
  scope: (turn: TurnScope) => S | null,
  exposure?: "always" | "discover",
): ToolSet<S> {
  return exposure ? { tools, scope, exposure } : { tools, scope };
}

/**
 * A tool as a runtime gets it: the kit has bound the call (the turn's
 * scope, every tool policy, approval, events), so an adapter only carries
 * it. There is no other way to run a kit tool.
 */
export interface BoundTool {
  tool: Tool<unknown>;
  call(
    input: unknown,
    options?: { signal?: AbortSignal; callId?: string },
  ): Promise<CallOutcome>;
}

/** An MCP server a plugin brings, for the runtime to attach (stdio or streamable HTTP). */
export type McpServerSpec =
  | {
      name: string;
      command: string;
      args?: readonly string[];
      env?: Readonly<Record<string, string>>;
    }
  | {
      name: string;
      url: string;
      headers?: Readonly<Record<string, string>>;
      /** False: it has no login (OAuth); a 401 is a failure like any other. */
      auth?: false;
      /** The client to log in as. Default: one registered as a person logs in. */
      oauth?: OAuthClient;
    };

/** A client registered with a server's authorization server beforehand. */
export interface OAuthClient {
  /** Absent: one is registered at each login, with these `scopes`. */
  clientId?: string;
  clientSecret?: string;
  /** What to ask for. Default: what the server says it needs. */
  scopes?: readonly string[];
}

/** What plugins want of the runtime itself, beyond the kit's tools. */
export interface RuntimeWants {
  mcp: readonly McpServerSpec[];
  /** Runtime-native tool names to disable, in the runtime's vocabulary. */
  deny: readonly string[];
  /** The host answers the runtime's permission requests and questions (there is an `approve`). */
  host?: { approvals: true; questions: true };
  /** The agent's skills, for an adapter that `carries.skills` (else the kit lists them in the opening). */
  skills?: SkillSource;
  /**
   * All the tools of its own the runtime is to have, in its vocabulary, at
   * every opening and resume (`RunSpec.runtimeTools`). Absent: as the runtime
   * has them. An adapter that `carries.tools` sees to it; another has all of
   * its own.
   */
  tools?: "none" | readonly string[];
}

/** A runtime's answer to one of its own permission requests. */
export type RuntimeDecision = "allow" | "deny";

/** A runtime, attached to one conversation. */
export interface Attached {
  /** The context host for the conversation's sessions. */
  host: ContextHost;
  /** The driver over those sessions, once the engine exists. */
  driver(engine: ContextEngine): Driver;
  /** The tools its sessions get (set once the engine's own tools are known; set again when they change). */
  setTools(tools: readonly BoundTool[]): Promise<void>;
  /** What one of the runtime's own requests asks; null: nobody need be asked (the adapter serves it). */
  describe?(requestId: string): Promise<RuntimeAsk | null>;
  /** Answer a permission request of the runtime's own (present when it can). */
  answer?(requestId: string, decision: RuntimeDecision): Promise<void>;
  /** Answer a question of the runtime's own (present when it can). */
  answerQuestion?(requestId: string, answer: QuestionAnswer): Promise<void>;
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
  attach(
    conversation: string,
    meta?: AttachMeta,
    wants?: RuntimeWants,
  ): Attached | Promise<Attached>;
  /** What it can do with `wants`; a plugin wanting what is absent fails assembly instead of running without it. Without `tools`, a run that limits the runtime's own opens all the same, and shows that it is not limited. */
  carries?: { mcp?: true; deny?: true; skills?: true; tools?: true };
}

/** A question a runtime asks the person (its own question tool). */
export interface RuntimeQuestion {
  id: string;
  question: string;
  options?: readonly { label: string; description?: string }[];
  multiSelect: boolean;
  /** Free text is an answer too. */
  allowOther: boolean;
  secret: boolean;
  /** It may be left without an answer (a form's field). */
  optional?: true;
}

/** The form an MCP server asks a person to fill in during a call (`elicitation/create`). Its fields are the request's `questions`, by name. */
export interface QuestionForm {
  /** Who asks: the server's name. */
  server: string;
  /** What it says it wants, in its words. */
  message: string;
  /** The fields as the server gave them: a flat JSON schema. */
  schema: {
    type: "object";
    properties: Readonly<Record<string, Readonly<Record<string, unknown>>>>;
    required?: readonly string[];
  };
  /** The tool call it belongs to; absent: one of several under way, and the server does not say which. */
  call?: { id: string; tool: string };
}

/** What a runtime's request asks, read off it by the adapter. */
export type RuntimeAsk =
  | { kind: "approval"; text?: string; tool?: string; input?: unknown }
  | { kind: "question"; questions: readonly RuntimeQuestion[] };

export type QuestionAnswer =
  | {
      answers: Readonly<
        Record<string, { selected?: readonly string[]; text?: string }>
      >;
    }
  | { declined: true; reason?: string };

/**
 * Where an approval is asked and for whom, when not the requester's own
 * turn stream: a crew sets these for its workers (the task's origin, the
 * profile as the grant's owner, the task as context).
 */
export interface ApprovalRouting {
  /** The stream to ask in; default the turn's stream. */
  where?: string;
  /** Whom a lasting grant belongs to; default the agent. */
  principal?: string;
  /** The requester's own stream, where it is told what became of it. Default: the turn's. */
  home?: string;
  /** Whom the ask and what is told of it are for (they mention it): with several runs, `<agent>/run/<id>`, so that only that one is woken. Default: the agent. */
  as?: string;
  /** The run of the agent it is for (`AgentOptions.runs`), where that is not its turn's: a crew says whose the task is. */
  run?: string;
  /** Shown with the request (which task it is for). */
  context?: string;
  /** Data for the requester's own stream while it waits on an ask elsewhere, and when that is over (a crew's `taskWaiting` / `taskResumed`). */
  waitMarks?: {
    waiting(id: string): Record<string, unknown>;
    resumed(id: string): Record<string, unknown>;
    /** Data for the entry in the requester's own stream that stops its work there (a crew's task), on "deny and stop". Kept with the ask, so it holds across restarts. */
    stopped?(id: string): Record<string, unknown>;
    /** The key of that entry (unique in the stream), read when it is asked: what else ends the same work there has it too, so it ends once (a crew's `taskEndKey`). */
    stopKey?(): Promise<string>;
  };
  /**
   * Stop the requester's work, on "deny and stop" (`by`: who answered). The
   * kit sets it to the agent's running turn; in memory only (after a
   * restart, the requester reads the answer on the ask).
   */
  stop?(by: string): Promise<void>;
}

/**
 * One approve for every hold: a kit tool's policy (`tool`), the runtime's
 * permission request (`runtime`) and the runtime's question (`question`).
 */
export type ApprovalRequest = ApprovalRouting &
  (
    | {
        kind: "tool";
        agent: string;
        turn: TurnScope;
        tool: Tool<unknown>;
        call: CallInfo;
        /**
         * The field of `call.input` that says which mount point the call is
         * for, by its name now. What is kept for the call goes by
         * `turn.mount`: a name may be another's later.
         */
        mountParam?: string;
        reason: string;
        details?: unknown;
        /** No lasting grant answers it. */
        everyTime?: true;
        /**
         * What a lasting grant is limited to (a policy's `hold.onlyFor`): one
         * given now is for this tool with this alone, and only such a one
         * answers it. `name`: what a mount point is called now. To an approve
         * that does not say it goes by this (`Approve.knowsOnlyFor`), the
         * request is `everyTime` as well.
         */
        onlyFor?: { id: string; name?: string };
        /** To be run on an allowing answer (`Approve.applies`): keep it with the ask. */
        apply?: HeldCall;
        /** Another policy's hold on this very call was asked just before, and allowed. */
        further?: true;
        signal: AbortSignal;
      }
    | {
        kind: "runtime";
        agent: string;
        turn: TurnScope | null;
        requestId: string;
        /** The runtime's kind of request. */
        type: string;
        ask: Extract<RuntimeAsk, { kind: "approval" }>;
        /** Aborts when the runtime no longer waits (answered, withdrawn, gone). */
        signal: AbortSignal;
        /** Answer later (after `pending`). */
        answer(decision: RuntimeDecision): Promise<void>;
      }
    | {
        kind: "question";
        agent: string;
        turn: TurnScope | null;
        requestId: string;
        type: string;
        questions: readonly RuntimeQuestion[];
        /** An MCP server asks, not the runtime. `answer` rejects (`FormError`) when an answer does not fit, and the form stays open. */
        form?: QuestionForm;
        signal: AbortSignal;
        answer(answer: QuestionAnswer): Promise<void>;
      }
  );

/**
 * `allow` / `deny` now, or pending: a held tool call fails `held` (with
 * `{ pending }`'s text, if given; the agent is woken when it is answered,
 * and calls again); a runtime request stays open for `answer`. A question
 * is answered only through `answer` (`deny` declines it).
 */
export interface Approve {
  (request: ApprovalRequest): Promise<AskAnswer>;
  /**
   * An agent that started says how its held calls are run once allowed:
   * those answered while it was away at once, others as they are. Returns
   * the unsubscribe. Absent: holds that ask for it are ordinary ones (the
   * agent calls again). Wrap an approve with `wrapApprove`, which keeps it.
   */
  applies?(agent: string, run: ApplyHeld): () => void;
  /**
   * It keeps the lasting grants of a request with `onlyFor` apart from the
   * tool's others. Absent: such requests come with `everyTime`, so that an
   * "always" for one thing is not taken for the tool everywhere, and the
   * agent says so once (`ApproveWarning`). `inboxApprove` has it, and
   * `wrapApprove` keeps it.
   */
  readonly knowsOnlyFor?: true;
  /**
   * The conversation whose own stream this is (`ApprovalRouting.home`) is
   * forgotten: end what was asked for it. What is still open is closed, and
   * no answer to it lets a call through or runs one. `inboxApprove` has it.
   */
  withdraw?(home: string): Promise<void>;
}

/** A held call as kept until it is answered. */
export interface HeldCall {
  /** The call's id when it was held. */
  id: string;
  tool: string;
  /** As given. Never of a tool with secret fields, nor with a token-shaped string in it: such a hold is an ordinary one. */
  input: unknown;
  /** The scope it was made in, and is run in. */
  turn: TurnScope;
}

/**
 * Run an allowed call on the agent's call path. `store` is its own, kept
 * beside the held call, for its receipt: called again after a crash, it does
 * not run a second time. `tell` gives the agent the outcome and is the end of
 * the held call; not telling leaves it for the next start.
 */
export type ApplyHeld = (
  held: HeldCall,
  o: {
    /** The ask that allowed it. */
    ask: string;
    store: KeyValue;
    tell(outcome: CallOutcome): Promise<void>;
    /** The run it was made in is not there any more (`AgentOptions.runs`): it is not run, and the ask says so. The end of the held call as well. */
    gone?(): Promise<void>;
  },
) => Promise<void>;

/**
 * A JSON key-value store. `kvContract` (`/testkit`) is what one has to keep
 * to. Every method is needed: what the kit keeps is written by several
 * callers, and maybe several processes, at once, so a store without `update`
 * is refused where it is given (`checkKv`), never made do with a `get` and a
 * `put`, which lose writes.
 */
export interface KeyValue {
  /** A copy of the value; `undefined`: no such key. */
  get(key: string): Promise<unknown>;
  /** `undefined` deletes the key. */
  put(key: string, value: unknown): Promise<void>;
  /**
   * Change one value from what it is: `fn` gets a copy of it (`undefined`:
   * none) and returns what it becomes (`undefined` deletes). Atomic against
   * every other write of the key, from other processes on the same store too.
   * `fn` is synchronous and does nothing else: it may be called again, with
   * what another writer left. When it throws, nothing changes and the call
   * rejects with that. Returns what is stored now.
   */
  update(key: string, fn: (value: unknown) => unknown): Promise<unknown>;
  /** Every key that starts with `prefix`, as it is written (no character is special), with its value. In no promised order. */
  list(prefix: string): Promise<KvEntry[]>;
}

export interface KvEntry {
  key: string;
  value: unknown;
}

/** Observers: they see, they do not steer. A throwing observer is ignored. */
export interface Observers {
  inbox?(event: InboxEvent): void;
  /** The agent's run (none for a crew's workers: the crew runs them). `run`: which, of an agent with several (`AgentOptions.runs`); null: the main one. Of the others only a plugin that says `runs` hears. */
  run?(event: RunEvent, run: string | null): void;
  tool?(event: ToolEvent, turn: TurnScope | null): void;
}

/** A span a plugin began; `end` it once. */
export interface PluginSpan {
  readonly ref: SpanRef;
  point(type: string, attrs?: Attrs): void;
  end(o?: { status?: SpanStatus; error?: string; attrs?: Attrs }): void;
}

/**
 * A plugin's telemetry: facts it records about its own work. Types are
 * prefixed with the plugin's name (`memory.upkeep`); a point or span goes
 * into the agent's running turn, else its running idle work, else stands
 * alone. Without the kit's `telemetry` nothing is recorded.
 */
export interface PluginTelemetry {
  /** What the host keeps besides facts. */
  readonly content: ContentLevel;
  point(type: string, attrs?: Attrs): void;
  span(type: string, name: string, attrs?: Attrs): PluginSpan;
  /** Keep a text as a blob (only at `full`). */
  blob(text: string): BlobRef | undefined;
}

/** What a plugin says of work it has under way beside turns (`PluginContext.work`). */
export interface WorkFacts {
  title?: string;
  /** Where it stands, in the plugin's words for it (a crew's `TaskStatus`). */
  status?: string;
  /** The tool that began it. */
  tool?: string;
  /** The stream it is in, or its result goes to. */
  stream?: string;
  /** The stream it was started from, when it has one of its own (a crew's task). */
  origin?: string;
  /** The agent that does it, when another one does. */
  agent?: string;
  /** The mount point it is filed under (`MountPoint.id`). */
  mount?: string;
  /** The agent's run it is for (`AgentOptions.runs`); absent: the main one. */
  run?: string;
  /** Epoch milliseconds. Default: when it was first told of. */
  startedAt?: number;
}

/**
 * How a plugin cancels work it told of: stop it, and have its end recorded
 * the way its other ends are, with `by`. False: it was over already, and
 * nothing was done. It is called once, and again only after it threw: then
 * it was not done, or not recorded.
 */
export type CancelWork = (options: CancelOptions) => boolean | Promise<boolean>;

/** What a plugin gets: the agent it is installed in, and ways to build more. */
export interface PluginContext {
  agent: string;
  conversation: string;
  /** This plugin's name. */
  plugin: string;
  inbox: Inbox;
  runtime: RuntimeAdapter;
  now(): Date;
  /** The turn running now, null between turns: the main run's. */
  turn(): TurnScope | null;
  /** All turns running now: with several runs (`AgentOptions.runs`), one of each at most. */
  turns(): TurnScope[];
  /** The run a stream is for (`AgentOptions.runs`); null: the main one, as for every stream of an agent without others; undefined: none. */
  runOf(stream: Stream): string | null | undefined;
  /** Storage of its own, from the host's (`kv` option): the agent's and plugin's names namespace it. */
  kv(name?: string): KeyValue;
  /** The agent's bridges (`createAgent({ bridges })`); the kit runs their inbound side. */
  bridges: readonly Bridge[];
  /** Decide again now whether to wake: something `classify` reads changed. Of every open run. */
  poke(): void;
  /**
   * A conversation's trace (what its agent did); null: none. This agent's own
   * is as it is now, with every call of the running turn the runtime told of
   * before this; another's is what is stored of it, where the kit keeps contexts.
   */
  trace(conversation: string): Promise<Trace | null>;
  /** Work for idle time: given way to when a turn is due (the agent's run); a worker runs it at once. */
  background(name: string, task: (signal: AbortSignal) => Promise<void>): void;
  /** Its mount points, when it is used by them (`Mounts.plugins`). */
  mounts?: PluginMounts;
  /** Read the tool sets again (after a function-valued set changed). */
  toolsChanged(): Promise<void>;
  /** Aborts when the agent closes. */
  signal: AbortSignal;
  /** Facts about the plugin's own work, for the kit's telemetry. */
  telemetry: PluginTelemetry;
  /**
   * Work of its own that goes on beside turns, for whoever watches the agent
   * (`Agent.activity`): what is the case now, said again when it changes;
   * null: it is over. With `cancel` the host can cancel it (`Agent.cancel`);
   * said again without, it no longer can.
   */
  work(id: string, facts: WorkFacts | null, cancel?: CancelWork): void;
  /**
   * How one of its parts stands now (an MCP server, a skill…), for whoever
   * watches the agent (`Agent.plugins`): said again when it changes; null:
   * the plugin no longer has it. With `reconnect` the host can have it
   * connected to now (`Agent.reconnect`): it rejects when it cannot be; with
   * `login` and `logout`, have a person log in to it (`Agent.login`); with
   * `trust`, approve what it runs (`Agent.trust`). Said again without, it no
   * longer can.
   */
  status(
    id: string,
    facts: PartFacts | null,
    actions?: PartActions | PartActions["reconnect"],
  ): void;
  /** The kit's approve, if any (to route a spawned agent's). */
  approve?: Approve;
  /** Another agent on the same kit (stores, runtime, policies, approve): a crew's worker, say. Not started. */
  spawn(options: SpawnOptions): Promise<Agent>;
}

/** An agent's own options; the kit's come from the agent that spawns it (`runtime` may be its own). */
export type SpawnOptions = Omit<AgentOptions, keyof KitOptions> & {
  runtime?: RuntimeAdapter;
  /** Its own approve (a crew routes its workers' to the person). */
  approve?: Approve;
};

/** A skill source, or one skill written in place. */
export type SkillEntry = SkillSource | SkillInput;

/** A skill of an agent, as `Agent.skills()` lists it. */
export interface SkillListing extends SkillMeta {
  invocation: SkillInvocation;
  /** Who gave it: a plugin's name, or `host`. */
  source: string;
}

/**
 * Text every session of the agent starts with (stable context, before
 * anything else): what the host or a plugin says about how things work.
 * Mechanisms, not scenarios; the longer how-to belongs in a skill.
 */
export type Instructions = string | (() => string | Promise<string>);

/** What a host, a profile or a plugin gives an agent. Every part is optional. */
export interface Capabilities {
  instructions?: Instructions;
  /** Skills: read when the agent does what one describes; they grant nothing. */
  skills?: readonly SkillEntry[];
  /** Tool sets, or single tools on the turn's scope. */
  tools?: readonly ToolEntry[];
  /** MCP servers for the runtime to attach (their tools are the runtime's, outside tool policies). */
  mcp?: readonly McpServerSpec[];
  /** Runtime-native tools to disable. */
  deny?: readonly string[];
  sources?: readonly ContextSource[];
  /** Refs these resolve become readable through recall. */
  resolvers?: readonly Resolver[];
}

/** What the agent is about to write into a stream with outside chats, for `WritesTo`. */
export interface OutsidePost {
  stream: Stream;
  /** The chats it would be sent to. */
  to: readonly Binding[];
  /** One of them reaches people a plugin knows (its contacts), and nobody else. */
  known(chat: Binding): boolean;
}

/**
 * Whom the agent may write to in outside chats. `contacts`: only where every
 * chat it goes to is known to a plugin (`PluginParts.knows`). `anyone`: no
 * rule. A function: the host's own.
 */
export type WritesTo =
  | "contacts"
  | "anyone"
  | ((post: OutsidePost) => boolean | Promise<boolean>);

/**
 * What a plugin adds: capabilities, and hooks only code can give.
 * `identify` and `route` are for what comes in through the agent's bridges:
 * the first plugin that answers wins, and what none answers is left to the
 * inbox's own.
 */
export interface PluginParts extends Capabilities, PortHooks {
  /** Whether an outside chat of a stream reaches only people it knows (for `writesTo`). */
  knows?(stream: Stream, chat: Binding): boolean;
  /** Most turns a minute driven by other agents' messages; the least of the plugins' holds, and the host's own `wake.agentPerMinute` before it. */
  agentPerMinute?: number;
  /** Capabilities the host takes from the runtime. */
  owns?: Ownership;
  /** Wake an inbox item as this class; undefined: ask the next plugin, then the default. */
  classify?(item: InboxItem): WakeClass | undefined;
  /**
   * Before an entry the agent writes, by whatever tool, goes into `stream`:
   * refuse it (the tool fails `denied`), or give it another body. Every
   * plugin's is asked, in order. Entries by others do not pass here.
   */
  posting?(
    stream: Stream,
    input: AppendInput,
  ): Promise<{ refuse: string } | { body: EntryBody } | undefined>;
  /** Turn policies, before the defaults (the first answer wins). */
  turnPolicies?: readonly TurnPolicy[];
  /** Tool policies, over every kit tool of the agent, after the host's. */
  toolPolicies?: readonly ToolPolicy<TurnScope>[];
  /** Decides what `classify` marks `screen` (the run's `screen`); one per agent. */
  screen?: Screen;
  observe?: Observers;
  /**
   * What it gives one conversation of the agent, beside its other parts, which
   * every one that has the plugin gets: called as each is opened, for the
   * main run too (and for the only one of an agent without `runs`). For what
   * is kept for each: what a session was told, a list of what is its own.
   * Null: nothing.
   */
  run?(run: PluginRun): RunParts | null | Promise<RunParts | null>;
  /** Of a stream it made for the agent: the run it is for; null: the main one. Undefined: not one of its. Asked before the host's `runs.of`. */
  runOf?(stream: Stream): string | null | undefined;
  start?(): Promise<void>;
  close?(): Promise<void>;
}

/** One conversation of the agent, for a plugin (`PluginParts.run`). */
export interface PluginRun {
  /** Null: the main run. */
  id: string | null;
  conversation: string;
  /** The inbox as this run has it: its own streams; for the main run all, though what it does in another's moves nothing there. */
  inbox: Inbox;
  /** The turn it has now. */
  turn(): TurnScope | null;
  /** The plugin's storage for this run: for the main one the same as `ctx.kv`. */
  kv(name?: string): KeyValue;
  poke(): void;
  background: PluginContext["background"];
  /** Aborts when the run closes. */
  signal: AbortSignal;
}

/** What a plugin gives one conversation. */
export type RunParts = Capabilities &
  Pick<PluginParts, "turnPolicies" | "toolPolicies" | "close">;

/**
 * The runs an agent has beside its main one (`AgentOptions.runs`): each with
 * a context, a session and a wake of its own, for the streams that are its.
 * They are opened when something comes for them, and closed when idle.
 */
export interface Runs {
  /**
   * The run a stream is for; null: the main one. Synchronous, and the same
   * answer for the same stream until `agent.runsChanged()`. One that throws or
   * gives undefined leaves the stream to no run: nobody is woken by it, and an
   * `error` event says so.
   */
  of(stream: Stream): string | null;
  /** What a run may have, asked each time it is opened; null: there is no such run. */
  spec(run: string): RunSpec | null | Promise<RunSpec | null>;
  /** How long a run with nothing to do stays open. Default: kitDefaults.runs.idleMs. */
  idleMs?: number;
  /** Most open at once, the main one not counted. Default: kitDefaults.runs.max. */
  max?: number;
}

/** A run other than the main one. What is not given, it does not have. Its own capabilities are its alone. */
export interface RunSpec extends Capabilities {
  /** The agent's plugins it has, by name; `host`: the agent's own capabilities. One that does not say `runs` cannot be named. */
  plugins: readonly string[];
  /** Of their tools, those it has. Default: all. The kit's own (inbox, skills, recall) and this run's `tools` are not asked about. */
  allowTool?(tool: { name: string; plugin: string; effect: Effect }): boolean;
  /** The runtime's own tools it has, in the runtime's names. Default: `none`. Best effort: a runtime that cannot be limited has all of its own (`activity().runs`: `runtimeTools`). */
  runtimeTools?: "none" | readonly string[];
  /**
   * The stream where people are asked what this run asks, and whom an
   * "always" belongs to (default `<agent>/run/<id>`). Absent: whatever would
   * be asked is refused.
   */
  asks?: { where: string; principal?: string };
  /** Policies for this run, after the agent's. */
  toolPolicies?: readonly ToolPolicy<TurnScope>[];
  runtime?: RuntimeAdapter;
  /** Passed to the runtime when it is attached. Default: the agent's. */
  meta?: AttachMeta;
  /** Its context engine's limits, policy and rendering. Default: the agent's. */
  context?: ContextTuning;
  /** One of its streams, that it is texted in (chat mode). */
  chat?: string;
  /** Its context conversation. Default: `<the main one's>/run/<id>`. */
  conversation?: string;
}

export interface AgentPlugin {
  name: string;
  /** It can be used in several conversations at once: what it keeps for one is made in `PluginParts.run`, and its tools go by the scope they are given. Without it, a run that names the plugin is not opened. */
  runs?: true;
  /** What it says about itself, listed with its parts (`Agent.plugins`). */
  about?: PluginAbout;
  /** Plugins that must be installed with it (by name); checked at assembly. */
  requires?: readonly string[];
  setup(ctx: PluginContext): PluginParts | Promise<PluginParts>;
}

/**
 * How a participant's context engine packs and goes on (`ContextOptions`):
 * for a host that knows its own limits (long instructions, a small window) or
 * its own framing. Everything else of the engine is the kit's.
 */
export type ContextTuning = Pick<
  ContextOptions,
  | "limits"
  | "shares"
  | "policy"
  | "rates"
  | "renderer"
  | "required"
  | "openingBlocks"
>;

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
  /** The host's own capabilities, before the plugins'. */
  own?: Capabilities;
  /** Its mount points. */
  mounts?: Mounts;
  /** The inbox tools; false: none; default: all, unprefixed. */
  inboxTools?: false | { prefix?: string };
  /** What the agent is told about the inbox, over `inboxText(prefix)`. */
  inboxText?: Partial<InboxText>;
  /** The agent's bridges, for its plugins. */
  bridges?: readonly Bridge[];
  /** Whom it may write to in outside chats. Default: `contacts` when it has bridges or a plugin that `knows`, else `anyone`. */
  writesTo?: WritesTo;
  /** Decide again whether to wake (`ctx.poke`); absent: nothing to do. */
  poke?(): void;
  /** What follows when a post answers entries of other streams. Default: `settleAnswered`. */
  answered?: NonNullable<InboxToolsOptions["answered"]>;
  /** Files the agent sends and opens (`message_post` files, `attachment_open`); absent: none. */
  files?: InboxFiles;
  /** Recall over the agent's streams and plugins' resolvers. Default: kitDefaults.agent.recall. */
  recall?: boolean;
  /** The runtime trace as opening context. Default: kitDefaults.agent.trace. */
  trace?: boolean;
  /** Receipts for writes, so a resumed turn does not do them again. Default: kitDefaults.agent.receipts. */
  receipts?: boolean;
  /** Tool policies for this participant, after the kit's (a profile's, say). */
  toolPolicies?: readonly ToolPolicy<TurnScope>[];
  /** Where `ctx.background` goes; absent: run at once. */
  background?(name: string, task: (signal: AbortSignal) => Promise<void>): void;
  contextStore?: ContextStore;
  /** Its context engine's limits, policy and rendering. */
  context?: ContextTuning;
}

export interface Assembled {
  engine: ContextEngine;
  driver: Driver;
  /** The inbox source: what it showed is committed when a turn starts. */
  source: NonNullable<RunOptions["source"]>;
  /** What sessions carry now (the always tools and, with discoverable ones, the catalog tools). */
  tools(): readonly BoundTool[];
  /** The discoverable ones by domain. */
  domains(): DomainInfo[];
  /** The mount points may not be what they were: take them as they are now. */
  mountsChanged(): Promise<void>;
  classify(item: InboxItem): WakeClass | undefined;
  /** The plugins' `identify` and `route`, as one. */
  hooks: Required<Pick<PortHooks, "identify" | "route">>;
  /** The least of the plugins'; absent: none gave one. */
  agentPerMinute?: number;
  turnPolicies: readonly TurnPolicy[];
  /** Call any of its tools, discoverable ones too, as the current turn. */
  call(name: string, input: unknown): Promise<CallOutcome>;
  /** A plugin's screen, if one gave it. */
  screen?: Screen;
  /** The runtime's own requests, as far as it can tell and answer them. */
  answer?(requestId: string, decision: RuntimeDecision): Promise<void>;
  describe?(requestId: string): Promise<RuntimeAsk | null>;
  answerQuestion?(requestId: string, answer: QuestionAnswer): Promise<void>;
  /** What goes on beside the run now: tool calls, plugins' work, spawned agents. */
  activity(): PartsActivity;
  /** Cancel a plugin's work. */
  cancel: WorkWatch["cancel"];
  /** Cancel work of an agent it spawned. */
  cancelIn: WorkWatch["cancelIn"];
  /** Have a plugin's part connected to now. */
  reconnect: WorkWatch["plugins"]["reconnect"];
  /** The same for a part of an agent it spawned. */
  reconnectIn: WorkWatch["reconnectIn"];
  /** Begin a person's login to a plugin's part, end it, and undo it. */
  login: WorkWatch["plugins"]["login"];
  completeLogin: WorkWatch["plugins"]["completeLogin"];
  logout: WorkWatch["plugins"]["logout"];
  /** The same for a part of an agent it spawned. */
  loginIn: WorkWatch["loginIn"];
  completeLoginIn: WorkWatch["completeLoginIn"];
  logoutIn: WorkWatch["logoutIn"];
  /** A request of the host's to a plugin's part's server, and to one of an agent it spawned. */
  fetch: WorkWatch["plugins"]["fetch"];
  fetchIn: WorkWatch["fetchIn"];
  /** What a plugin's part would run, and a person's approval of it. */
  trustSubject: WorkWatch["plugins"]["trustSubject"];
  trust: WorkWatch["plugins"]["trust"];
  untrust: WorkWatch["plugins"]["untrust"];
  /** The same for a part of an agent it spawned. */
  trustSubjectIn: WorkWatch["trustSubjectIn"];
  trustIn: WorkWatch["trustIn"];
  untrustIn: WorkWatch["untrustIn"];
  /** Every change to that, and to the plugins' parts. */
  on(listener: (event: PartsEvent) => void): () => void;
  /** The installed plugins and how their parts stand. */
  plugins(): PluginStatus[];
  /** Its skills as they are now. */
  skills(): Promise<SkillListing[]>;
  /** What goes with the entries of a chat (skills people ask for). Absent: it has no skills. */
  carry?: SkillUse["carry"];
  /** Whether `writesTo` lets it write in a stream to these chats. */
  mayWrite(stream: Stream, to: readonly Binding[]): Promise<boolean>;
  /** Tell the plugins' run observers (and the kit's telemetry). */
  observeRun(event: RunEvent): void;
  /** The run that drives these parts, for the kit's telemetry. */
  bindRun(run: Run): void;
  /** One of its bridges stands otherwise with its platform. */
  observeLink(link: BridgeLink): void;
  start(): Promise<void>;
  close(): Promise<void>;
}
