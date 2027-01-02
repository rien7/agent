/**
 * Assembling a participant: the host's capabilities, plugins' parts, the
 * inbox (always: an agent is a member of streams), recall, the trace and
 * receipts, on an attached runtime.
 */

import {
  type ContextEngine,
  type ContextStore,
  contextDefaults,
  createContext,
  memoryContextStore,
  type Ownership,
  readTrace,
} from "@rien7/agent-context";
import type { ContextSource, Resolver } from "@rien7/agent-context/core";
import {
  conversationResolver,
  traceSource,
} from "@rien7/agent-context/sources";
import {
  type Binding,
  type Inbox,
  InboxError,
  type InboxFiles,
  type InboxText,
  type InboxToolsOptions,
  inboxArchive,
  inboxSource,
  inboxText,
  inboxTools,
  type Stream,
  type SyncResult,
  settleAnswered,
} from "@rien7/agent-inbox";
import {
  type Bridge,
  type BridgeLink,
  type RunBridgesOptions,
  type RunningBridges,
  runBridges,
} from "@rien7/agent-inbox/bridges";
import { createMemoryIndex, type SearchIndex } from "@rien7/agent-index";
import {
  type CancelOutcome,
  kvRunStore,
  type Run,
  type RunEvent,
  type RunOptions,
  type RunStore,
  type TurnPolicy,
  type WakePolicy,
  wakeCounts,
} from "@rien7/agent-run";
import type { Telemetry } from "@rien7/agent-telemetry";
import {
  type Ask,
  type AskAnswer,
  type CallOutcome,
  type Catalog,
  type CatalogOptions,
  type Effect,
  fail,
  holdWidening,
  invoke,
  redact,
  resultText,
  type Spill,
  type Tool,
  type ToolEvent,
  ToolFailure,
  type ToolPolicy,
  toolCatalog,
  toolDefaults,
} from "@rien7/agent-tools";
import type {
  Activity,
  AgentCancelOptions,
  AgentEvent,
  AnyWork,
} from "./activity.ts";
import {
  type CallsWatch,
  type WorkWatch,
  watchCalls,
  watchWork,
} from "./activity-watch.ts";
import { routeApprove, wrapApprove } from "./approvals.ts";
import { kitDefaults } from "./defaults.ts";
import { driveRun, lateRun } from "./drive.ts";
import { keySegment } from "./keys.ts";
import {
  hasField,
  type MountState,
  mountedTool,
  mountName,
  mountPolicy,
  mountState,
  mountsOf,
  mountsTogether,
} from "./mounts.ts";
import { gone, type OtherRuns, otherRuns, ownTurns } from "./other-runs.ts";
import {
  LoginError,
  type LoginOptions,
  type LoginStart,
  type PartRef,
  type PluginStatus,
  type ReconnectOutcome,
  type ServerFetch,
  ServerFetchError,
  type TrustOptions,
} from "./plugin-status.ts";
import {
  type AgentPeers,
  agentPeers,
  isAgentPeers,
} from "./plugins/agent-peers.ts";
import { createReceipts, hasReceipts, type Receipts } from "./receipts.ts";
import { type RunOf, runOfOwn, runView } from "./run-view.ts";
import type { SecretStore } from "./secrets.ts";
import { onList, skillUse } from "./skill-use.ts";
import {
  combineSkills,
  inlineSkills,
  type SkillInput,
  type SkillSource,
} from "./skills.ts";
import { skillReadTool, skillsCatalogSource } from "./skills-context.ts";
import { checkKv, memoryKv as memoryStore, prefixKv } from "./stores.ts";
import {
  type AgentWatch,
  type SurfaceTool,
  surfaceOf,
  watchAgent,
} from "./telemetry.ts";
import { TrustError, type TrustSubject } from "./trust.ts";
import type {
  AgentPlugin,
  ApplyHeld,
  Approve,
  Assembled,
  AssembleSpec,
  AttachMeta,
  BoundTool,
  Capabilities,
  ContextTuning,
  DomainInfo,
  Instructions,
  KeyValue,
  Mounts,
  PluginContext,
  PluginParts,
  Runs,
  RuntimeAdapter,
  RuntimeDecision,
  RuntimeWants,
  SkillEntry,
  SkillListing,
  ToolEntry,
  ToolSet,
  TurnScope,
  WritesTo,
} from "./types.ts";

/** The call path of every kit tool. */
export interface KitCalls {
  /** Over every kit tool of every participant, first. */
  policies?: readonly ToolPolicy<TurnScope>[];
  /**
   * How calls their tool says widen what the agent may do (`Tool.leeway`)
   * are held: always, each time, before any other policy's hold. Tools that
   * say nothing are not concerned.
   */
  widening?: Parameters<typeof holdWidening>[0];
  /** Every call's start and end. */
  onEvent?: (event: ToolEvent, turn: TurnScope | null) => void;
  /**
   * Where the whole of a result longer than its tool's `maxChars` is kept,
   * somewhere the agent can read in that turn (its working directory, for a
   * runtime with file tools); the model reads the start and where the rest
   * is. Absent: the start alone, and that the rest is not kept.
   */
  spill?: Spill<TurnScope>;
  /** The catalog over discoverable sets (prefix, budgets, ranking), and how its domains are listed. */
  catalog?: Omit<
    CatalogOptions<TurnScope>,
    "always" | "discover" | "domains"
  > & {
    /**
     * The list of domains every session has in its context; its changes
     * reach a running one as any stable context's. Default:
     * `domainsText(prefix)`. False: none, as the host tells of them itself
     * (`Agent.domains`). `param`: what the tools' parameter for a mount point
     * is called, but for a tool that has a field of that name.
     */
    list?: false | ((domains: readonly DomainInfo[], param: string) => string);
  };
}

export interface KitOptions {
  inbox: Inbox;
  runtime: RuntimeAdapter;
  /**
   * Where the kit keeps what must outlive the process, split by key prefix:
   * each run's record (`run/<agent>`), each conversation's context
   * (`ctx/<conversation>/`), plugins' storage (`kv/<namespace>/`: reminders,
   * jobs). Default in memory. `sqliteKv` / `pgKv` beside the inbox.
   */
  store?: KeyValue;
  /**
   * Where what is secret goes, by the host's own means (the system's keychain,
   * a secrets service, `sealedSecrets` over a store): tokens its bridges need
   * again after a restart, under `<agent>/bridge/<id>/`. Absent: they are in
   * memory only, and never in `store`.
   */
  secrets?: SecretStore;
  /** A context store per conversation, over `store`'s. */
  contextStore?: (conversation: string) => ContextStore;
  /** The recall index; default in memory. */
  index?: () => SearchIndex;
  /** Plugins' storage by namespace (`<agent>/<plugin>[/<name>]`, the names as `keySegment` writes them), over `store`'s. */
  kv?: (namespace: string) => KeyValue;
  calls?: KitCalls;
  /** Held tool calls and the runtime's permission requests; absent: holds fail `held`, runtime requests are only reported. */
  approve?: Approve;
  /**
   * Where every participant's telemetry goes (`createTelemetry` in
   * `@rien7/agent/telemetry`): turns, context packing, model and tool
   * calls, plugins' own facts. Absent: nothing is recorded.
   */
  telemetry?: Telemetry;
  now?: () => Date;
}

const memoryKv = new WeakMap<KitOptions, Map<string, KeyValue>>();

/** Storage of its own for each list of names. The last may be a path of the plugin's own making. */
export function kvOf(kit: KitOptions, namespace: string): KeyValue {
  if (kit.kv) return checkKv(kit.kv(namespace));
  if (kit.store) return prefixKv(kit.store, `kv/${namespace}/`);
  const m = memoryKv.get(kit) ?? new Map<string, KeyValue>();
  memoryKv.set(kit, m);
  const kv = m.get(namespace) ?? memoryStore();
  m.set(namespace, kv);
  return kv;
}

/** Delete what is under these namespaces, and all below them. */
export async function eraseKv(kit: KitOptions, namespaces: readonly string[]) {
  for (const n of namespaces) {
    const kv = kvOf(kit, n);
    for (const { key } of await kv.list("")) await kv.put(key, undefined);
    for (const name of memoryKv.get(kit)?.keys() ?? [])
      if (name.startsWith(`${n}/`)) memoryKv.get(kit)?.delete(name);
  }
}

/** Where the kit keeps a conversation's context; null: nowhere shared (each engine's own memory). */
export function contextStoreOf(
  kit: KitOptions,
  conversation: string,
): ContextStore | null {
  return (
    kit.contextStore?.(conversation) ??
    (kit.store ? prefixKv(kit.store, `ctx/${keySegment(conversation)}/`) : null)
  );
}

/**
 * Names go into keys as segments (`keySegment`). An earlier version wrote
 * them as they were, which is the same for a name without `%`, `/` and `|`.
 * For one that has any, what it kept is under another prefix, which may hold
 * another agent's keys as well: moving it is the host's to decide
 * (`moveKeys`), and starting without it would lose it unseen.
 */
async function refuseOldKeys(kit: KitOptions, spec: AssembleSpec) {
  if (!kit.store) return;
  const agent = keySegment(spec.agent);
  const names = kit.kv
    ? []
    : [
        ...(spec.plugins ?? []).map((p) => ["", p.name] as const),
        ...(spec.bridges ?? []).map((b) => ["bridge/", b.id] as const),
      ];
  const moved = [
    ...(kit.kv ? [] : [[`kv/${spec.agent}/`, `kv/${agent}/`]]),
    ...names.map(([of, name]) => [
      `kv/${agent}/${of}${name}/`,
      `kv/${agent}/${of}${keySegment(name)}/`,
    ]),
    ...(kit.contextStore || spec.contextStore
      ? []
      : [
          [
            `ctx/${spec.conversation}/`,
            `ctx/${keySegment(spec.conversation)}/`,
          ],
        ]),
  ] as [string, string][];
  for (const [old, now] of moved)
    if (old !== now && (await kit.store.list(old)).length > 0)
      throw new Error(
        `the store has keys an earlier version wrote under ${JSON.stringify(old)}, and they are now under ${JSON.stringify(now)}: move them once, with \`moveKeys(store, ${JSON.stringify(old)}, ${JSON.stringify(now)})\``,
      );
}

/** What sessions are told of the domains (`KitCalls.catalog.list`), naming the tools. */
export const domainsText =
  (prefix: string = toolDefaults.catalog.prefix) =>
  (
    domains: readonly DomainInfo[],
    param: string = kitDefaults.mounts.param,
  ): string =>
    [
      `Tools that are not loaded, by domain. ${prefix}domain_open gives all the tools of one with their schemas; ${prefix}tool_call runs one.`,
      ...domains.map(
        (d) =>
          `- ${d.name} (${d.tools} ${d.tools === 1 ? "tool" : "tools"}${d.mounts ? `; ${param}: ${d.mounts.join(", ")}` : ""})${d.about ? `: ${d.about}` : ""}`,
      ),
    ].join("\n");

/** The domains there are, one line each. */
function domainsSource(
  domains: () => readonly DomainInfo[],
  text: (domains: readonly DomainInfo[]) => string,
): ContextSource {
  return {
    id: "domains",
    async blocks() {
      const all = domains();
      return all.length === 0
        ? []
        : [
            {
              id: "domains.list",
              source: "domains",
              delivery: "stable" as const,
              priority: 450,
              text: text(all),
              summary: `${all.length} domains of tools`,
            },
          ];
    },
  };
}

/** A set's tool on the turn's scope: the set's own scope is derived inside, so every call meets the same pipeline. */
function scoped(
  // biome-ignore lint/suspicious/noExplicitAny: a set of any scope type
  tool: Tool<any>,
  set: ToolSet,
  receipts?: Receipts,
  /** Whatever the tool says of receipts. */
  always = false,
): Tool<TurnScope> {
  const keep = receipts && (always || hasReceipts(tool as Tool<never>));
  return {
    ...tool,
    run: (input, c) => {
      const scope = set.scope(c.scope);
      if (scope === null)
        return fail("denied", "this tool is not available in this turn");
      const ctx = {
        ...c,
        scope,
        invoke: (inner: Tool<TurnScope>, i: unknown) =>
          c.invoke(scoped(inner, set, receipts), i),
      };
      return keep
        ? receipts.run(tool, input, ctx, c.scope)
        : tool.run(input, ctx);
    },
  };
}

/** Whether a held call's input may be stored: nothing in it is ever masked where calls are reported. */
const keepable = (r: { tool: Tool<TurnScope>; raw: unknown }) =>
  r.tool.input.secrets().length === 0 &&
  JSON.stringify(redact(r.tool.input, r.raw)) === JSON.stringify(r.raw);

const quiet = (f: () => void) => {
  try {
    f();
  } catch {
    // An observer does not change what happens.
  }
};

/** What the agent is told about its inbox: the tools' names, then the host's own words. */
const wordsOf = (o: {
  inboxTools?: false | { prefix?: string };
  inboxText?: Partial<InboxText>;
}): InboxText => ({
  ...inboxText(o.inboxTools === false ? undefined : o.inboxTools?.prefix),
  ...o.inboxText,
});

/** Whom the agent may write to: what it was given, else its default. */
const writesToOf = (
  spec: AssembleSpec,
  parts: readonly PluginParts[],
): WritesTo =>
  spec.writesTo ??
  (spec.bridges || parts.some((p) => p.knows) ? "contacts" : "anyone");

/** Whether `writesTo` lets it write in `stream` to these chats. */
async function mayWrite(
  spec: AssembleSpec,
  parts: readonly PluginParts[],
  stream: Stream,
  to: readonly Binding[],
): Promise<boolean> {
  const rule = writesToOf(spec, parts);
  if (to.length === 0 || rule === "anyone") return true;
  const known = (b: Binding) =>
    parts.some((p) => p.knows?.(stream, b) ?? false);
  return rule === "contacts" ? to.every(known) : rule({ stream, to, known });
}

/**
 * The inbox as the agent's own tools and plugins write to it: what `agent`
 * writes goes only where `writesTo` lets it, and passes every plugin's
 * `posting`.
 */
const asAgent = (
  inbox: Inbox,
  spec: AssembleSpec,
  parts: readonly PluginParts[],
): Inbox => ({
  ...inbox,
  async append(id, input, options) {
    if (input.author !== spec.agent) return inbox.append(id, input, options);
    const guards = parts.flatMap((p) => (p.posting ? [p] : []));
    if (guards.length === 0 && writesToOf(spec, parts) === "anyone")
      return inbox.append(id, input, options);
    const stream = await inbox.stream(id);
    if (!stream) return inbox.append(id, input, options);
    const to = options?.deliver ?? stream.bindings;
    if (!(await mayWrite(spec, parts, stream, to)))
      throw new InboxError("denied", kitDefaults.agent.refused);
    let given = input;
    for (const p of guards) {
      const r = await p.posting?.(stream, given);
      if (!r) continue;
      if ("refuse" in r) throw new InboxError("denied", r.refuse);
      given = { ...given, body: r.body };
    }
    return inbox.append(id, given, options);
  },
});

/** The kit's part of an agent's options. */
const kitOf = (k: KitOptions): KitOptions => ({
  inbox: k.inbox,
  runtime: k.runtime,
  ...(k.store ? { store: k.store } : {}),
  ...(k.contextStore ? { contextStore: k.contextStore } : {}),
  ...(k.index ? { index: k.index } : {}),
  // Spawned agents share the spawner's storage, its default included.
  kv: k.kv ?? ((namespace) => kvOf(k, namespace)),
  ...(k.calls ? { calls: k.calls } : {}),
  ...(k.approve ? { approve: k.approve } : {}),
  ...(k.telemetry ? { telemetry: k.telemetry } : {}),
  ...(k.now ? { now: k.now } : {}),
});

/** A part, and who gave it: `host`, or the plugin's name. */
export interface Given {
  by: string;
  about?: string | undefined;
  part: PluginParts;
  /** It can be used in several conversations at once (`AgentPlugin.runs`). */
  runs?: boolean;
  /** One run's alone: nothing of it is left out. */
  own?: true;
}

/** What one conversation has of its agent. */
export interface Share {
  /** Null: the main run's, which has all. */
  run: string | null;
  inbox: Inbox;
  given: readonly Given[];
  mounts: MountState | null;
  /** Whether it has a tool of a plugin's or of the agent's own. Absent: it has all. */
  allows?(tool: { name: string; plugin: string; effect: Effect }): boolean;
  /** Why a tool it was given is not its any more. */
  taken?(tool: {
    name: string;
    plugin: string;
    effect: Effect;
    own: boolean;
  }): boolean;
  /** Policies after all others. */
  policies?: readonly ToolPolicy<TurnScope>[];
  approve?: Approve | undefined;
  /** What it is to have of the runtime's own tools. */
  runtimeTools?: RuntimeWants["tools"];
  sources?: readonly ContextSource[];
}

/** What the parts of an agent need to know of its runs, which come later. */
interface Hub {
  turns(): TurnScope[];
  runs?: Runs;
  report(error: string): void;
}

/** A conversation as the agent's parts need it: to find its trace and its calls, and to have it take new tools. */
export interface Opened {
  id: string;
  calls: CallsWatch;
  /** Null until it has one. */
  engine: ContextEngine | null;
  /** Build its tools as they are now, and give them to its sessions. */
  refresh(): Promise<void>;
  /** Build them for the mount points as last read. */
  mounted(): void;
}

/**
 * What is once for an agent, however many conversations it has: the plugins'
 * parts, with their work and the agents they spawned, and its mount points.
 */
export interface AgentParts {
  given: readonly Given[];
  live: WorkWatch;
  /** The mount points of a run (its own reading of them), until `dropMounts`. */
  mountsFor(run: string | null): MountState | null;
  dropMounts(run: string): void;
  /** Counts the changes to the mount points. */
  mountsAt(): number;
  /** Read a run's. Throws when they cannot be. */
  readMounts(run: string | null): void;
  runOf: RunOf;
  /** Ask again for the streams no run was found for. */
  forgetLost(): void;
  /** Have the plugins follow the last change, once. */
  followMounts(): void;
  mountsChanged(): Promise<void>;
  /** The conversations that are open. */
  conversations: Set<Opened>;
  /** Whether calls a person allows later can be run (from its start). */
  applying(): boolean;
  inbox: Inbox;
  hooks: Assembled["hooks"];
  classify: Assembled["classify"];
  agentPerMinute?: number;
  mayWrite: Assembled["mayWrite"];
  /** Let the plugins' observers hear the inbox. */
  listen(): void;
  start(apply: ApplyHeld): Promise<void>;
  /** Nothing new begins: calls a person allows are not run, and what the plugins do in the background is told to stop. */
  stop(): void;
  closeParts(): Promise<void>;
}

/** What of a spec is about its conversation. */
export type ConversationSpec = Omit<
  AssembleSpec,
  "plugins" | "own" | "mounts" | "bridges" | "writesTo"
>;

/** Set the plugins up. `watch`: of the agent's own conversation, whose telemetry the plugins' facts are in. */
async function openParts(
  kit: KitOptions,
  spec: AssembleSpec,
  watch: AgentWatch,
  hub: Hub,
): Promise<AgentParts> {
  const parts: PluginParts[] = spec.own ? [spec.own] : [];
  const inbox = asAgent(kit.inbox, spec, parts);
  const now = kit.now ?? (() => new Date());
  const plugins = spec.plugins ?? [];
  const installed = new Set(plugins.map((p) => p.name));
  if (installed.size < plugins.length || (spec.own && installed.has("host")))
    throw new Error(
      `two plugins are named ${plugins.find((p, i) => plugins.findIndex((q) => q.name === p.name) !== i || (spec.own && p.name === "host"))?.name}`,
    );
  for (const p of plugins)
    for (const r of p.requires ?? [])
      if (!installed.has(r))
        throw new Error(`plugin ${p.name} requires plugin ${r}`);
  const states = new Map<string | null, MountState>();
  const mountsFor = (run: string | null) => {
    if (!spec.mounts) return null;
    const had = states.get(run);
    if (had) return had;
    const state = mountState(spec.mounts, installed, run);
    states.set(run, state);
    // Until they can be read there are none, and the turns and calls that read them say why.
    quiet(() => {
      if (state.read() && run !== null) mountsAt++;
    });
    return state;
  };
  let mountsAt = 0;
  /** The change the plugins followed last. */
  let followed = 0;
  mountsFor(null);
  /** Those of every open run, for the plugins. */
  const mounts = spec.mounts
    ? mountsTogether(() => [...states.values()])
    : null;
  /** Streams said to be for no run. */
  const lost = new Set<string>();
  const runOf: RunOf = (st) => {
    if (!hub.runs) return null;
    const own = runOfOwn(spec.agent, st);
    if (own !== null) return own;
    for (const p of parts) {
      const r = p.runOf?.(st);
      if (r !== undefined) return r;
    }
    let why = "it gave none";
    try {
      const r = hub.runs.of(st) as string | null | undefined;
      if (r !== undefined) return r;
    } catch (e) {
      why = e instanceof Error ? e.message : String(e);
    }
    if (!lost.has(st.id)) {
      lost.add(st.id);
      hub.report(`runs.of: no run for stream ${st.id}: ${why}`);
    }
    return undefined;
  };
  const conversations = new Set<Opened>();
  /** Plugins with something to do when the mount points change. */
  const following = new Set<() => void | Promise<void>>();

  const closing = new AbortController();
  const live = watchWork(() => now().getTime());
  const background =
    spec.background ??
    ((_name: string, task: (signal: AbortSignal) => Promise<void>) => {
      void task(closing.signal).catch(() => undefined);
    });
  /** `approve`, for plugins: a call that waits for a form shows as one a person is asked about. */
  const asks =
    kit.approve &&
    routeApprove(kit.approve, (r) => {
      if (r.kind === "question" && r.form?.call) {
        const { id } = r.form.call;
        for (const c of conversations)
          if (c.calls.has(id)) {
            const over = c.calls.asking(id);
            r.signal.addEventListener("abort", () => over(), { once: true });
          }
      }
      return r;
    });
  const given: Given[] = spec.own
    ? [{ by: "host", part: spec.own, runs: true }]
    : [];
  for (const p of plugins) {
    live.plugins.installed(p.name, p.about);
    const ctx: PluginContext = {
      agent: spec.agent,
      conversation: spec.conversation,
      plugin: p.name,
      inbox,
      runtime: spec.runtime ?? kit.runtime,
      now,
      turn: spec.turn,
      turns: hub.turns,
      runOf,
      kv: (name) =>
        kvOf(
          kit,
          `${keySegment(spec.agent)}/${keySegment(p.name)}${name ? `/${name}` : ""}`,
        ),
      bridges: spec.bridges ?? [],
      poke: () => spec.poke?.(),
      trace: async (c) => {
        for (const o of conversations)
          if (o.engine && o.id === c) return o.engine.trace(c);
        const store = contextStoreOf(kit, c);
        return store ? readTrace(store, c) : null;
      },
      background: (name, task) => background(`${p.name}:${name}`, task),
      toolsChanged: async () => {
        await Promise.all([...conversations].map((c) => c.refresh()));
      },
      signal: closing.signal,
      telemetry: watch.plugin(p.name),
      work: (id, facts, cancel) => live.work(p.name, id, facts, cancel),
      status: (id, facts, actions) =>
        live.plugins.set(p.name, id, facts, actions),
      ...(asks ? { approve: asks } : {}),
      ...(mounts?.by(p.name)
        ? {
            mounts: {
              param: mounts.param,
              about: mounts.about,
              points: () => mounts.of(p.name),
              name: mounts.name,
              onChange: (fn) => {
                following.add(fn);
                return () => void following.delete(fn);
              },
            },
          }
        : {}),
      spawn: async (s) =>
        live.spawned(await createAgent({ ...kitOf(kit), ...s })),
    };
    try {
      const part = await p.setup(ctx);
      parts.push(part);
      given.push({
        by: p.name,
        about: p.about?.description,
        part,
        runs: p.runs === true,
      });
    } catch (e) {
      throw new Error(
        `plugin ${p.name}: ${e instanceof Error ? e.message : e}`,
      );
    }
  }

  const inboxObservers = parts.flatMap((p) =>
    p.observe?.inbox ? [p.observe.inbox] : [],
  );
  let unwatch: (() => void) | undefined;
  /** Set while its allowed calls can be run. */
  let unapply: (() => void) | undefined;
  const rates = parts.flatMap((p) =>
    p.agentPerMinute === undefined ? [] : [p.agentPerMinute],
  );
  const classifiers = parts.flatMap((p) => (p.classify ? [p.classify] : []));
  return {
    given,
    live,
    mountsFor,
    dropMounts(run) {
      if (states.delete(run)) mountsAt++;
    },
    runOf,
    forgetLost: () => lost.clear(),
    mountsAt: () => mountsAt,
    readMounts(run) {
      if (states.get(run)?.read()) mountsAt++;
    },
    followMounts() {
      if (followed === mountsAt) return;
      followed = mountsAt;
      for (const fn of following)
        void Promise.resolve()
          .then(fn)
          .catch(() => undefined);
    },
    async mountsChanged() {
      if (!mounts) return;
      // One that fails is made up for by the next turn or call.
      mountsAt++;
      mounts.read();
      for (const c of conversations) c.mounted();
      followed = mountsAt;
      await Promise.allSettled([...following].map(async (fn) => fn()));
    },
    conversations,
    applying: () => unapply !== undefined,
    inbox,
    hooks: {
      identify: async (who) => {
        for (const p of parts) {
          const m = await p.identify?.(who);
          if (m) return m;
        }
        return null;
      },
      route: async (input) => {
        for (const p of parts) {
          const st = await p.route?.(input);
          if (st) return st;
        }
        return null;
      },
    },
    ...(rates.length ? { agentPerMinute: Math.min(...rates) } : {}),
    classify: (item) => {
      for (const c of classifiers) {
        const r = c(item);
        if (r !== undefined) return r;
      }
      return undefined;
    },
    mayWrite: (stream, to) => mayWrite(spec, parts, stream, to),
    listen() {
      if (inboxObservers.length)
        unwatch ??= inbox.on((e) => {
          for (const o of inboxObservers) quiet(() => o(e));
        });
    },
    async start(apply) {
      for (const p of parts) await p.start?.();
      unapply ??= kit.approve?.applies?.(spec.agent, apply);
    },
    stop() {
      unapply?.();
      unapply = undefined;
      closing.abort();
      unwatch?.();
    },
    async closeParts() {
      for (const p of [...parts].reverse())
        await p.close?.().catch(() => undefined);
    },
  };
}

/** All of an agent's parts, for its main run. */
const wholeOf = (
  kit: KitOptions,
  agent: AgentParts,
  inbox: Inbox = agent.inbox,
): Share => ({
  run: null,
  inbox,
  given: agent.given,
  mounts: agent.mountsFor(null),
  approve: kit.approve,
});

/** One conversation on an agent's parts: its context, its session, its tools and the path of their calls. */
export async function openConversation(
  kit: KitOptions,
  spec: ConversationSpec,
  agent: AgentParts,
  watch: AgentWatch,
  share: Share,
) {
  const undo: (() => unknown)[] = [];
  try {
    return await buildConversation(kit, spec, agent, watch, share, undo);
  } catch (e) {
    for (const f of undo.reverse())
      await Promise.resolve()
        .then(f)
        .catch(() => undefined);
    throw e;
  }
}

async function buildConversation(
  kit: KitOptions,
  spec: ConversationSpec,
  agent: AgentParts,
  watch: AgentWatch,
  share: Share,
  /** What is to be done when it cannot be built. */
  undo: (() => unknown)[],
) {
  const { live } = agent;
  const { mounts, inbox, run: runId } = share;
  const now = kit.now ?? (() => new Date());
  const closing = new AbortController();
  undo.push(() => closing.abort());
  const background =
    spec.background ??
    ((_name: string, task: (signal: AbortSignal) => Promise<void>) => {
      void task(closing.signal).catch(() => undefined);
    });
  const kvAt = `${keySegment(spec.agent)}/${runId === null ? "" : `runs/${keySegment(runId)}/`}`;
  const given: Given[] = [];
  /** What is this conversation's alone of the plugins'. */
  const ownParts: PluginParts[] = [];
  for (const g of share.given) {
    given.push(g);
    if (!g.part.run) continue;
    const part = await g.part.run({
      id: runId,
      conversation: spec.conversation,
      inbox,
      turn: spec.turn,
      kv: (name) =>
        kvOf(kit, `${kvAt}${keySegment(g.by)}${name ? `/${name}` : ""}`),
      poke: () => spec.poke?.(),
      background: (name, task) => background(`${g.by}:${name}`, task),
      signal: closing.signal,
    });
    if (!part) continue;
    ownParts.push(part);
    undo.push(() => part.close?.());
    given.push({ ...g, part });
  }
  const parts = given.map((g) => g.part);
  const calls = watchCalls(
    () => now().getTime(),
    runId === null
      ? live.tell
      : (event) => live.tell({ kind: "run", run: runId, event }),
  );
  const opened: Opened = {
    id: spec.conversation,
    calls,
    engine: null,
    refresh: async () => undefined,
    mounted: () => undefined,
  };
  agent.conversations.add(opened);
  undo.push(() => {
    agent.conversations.delete(opened);
    calls.close();
  });

  // What the runtime itself must do.
  const runtime = spec.runtime ?? kit.runtime;
  const sourcesOf = (live: boolean) =>
    given.flatMap(({ by, part }) => {
      const own = (part.skills ?? []).filter((e) => isLive(e) === live);
      return own.length ? [{ source: skillsOf(own), by }] : [];
    });
  const skillSources = sourcesOf(false);
  const skills = skillSources.length ? combineSkills(skillSources) : null;
  /** Those made when a person asks for one: not the model's, nor the runtime's. */
  const liveSources = sourcesOf(true);
  // Two skills with one name fail here, not in a turn.
  if (skills) await skills.list();
  const nativeSkills = skills !== null && runtime.carries?.skills === true;
  // What the agent forbids its runtime holds for every run on it.
  const denied =
    runtime === kit.runtime
      ? [...agent.given.map((g) => g.part), ...parts]
      : parts;
  const wants: RuntimeWants = {
    mcp: parts.flatMap((p) => p.mcp ?? []),
    deny: [...new Set(denied.flatMap((p) => p.deny ?? []))],
    ...(share.approve ? { host: { approvals: true, questions: true } } : {}),
    ...(nativeSkills && skills ? { skills } : {}),
    ...(share.runtimeTools === undefined ? {} : { tools: share.runtimeTools }),
  };
  if (wants.mcp.length && !runtime.carries?.mcp)
    throw new Error(
      "a plugin brings MCP servers; the runtime cannot attach them",
    );
  if (wants.deny.length && !runtime.carries?.deny)
    throw new Error("a plugin disables runtime tools; the runtime cannot");
  const servers = new Set<string>();
  for (const m of wants.mcp) {
    if (servers.has(m.name))
      throw new Error(`two MCP servers are named ${m.name}`);
    servers.add(m.name);
  }

  // What people ask for, with the entries they ask in.
  const use =
    skills || liveSources.length
      ? skillUse({
          skills: skills ?? inlineSkills([]),
          ...(liveSources.length ? { live: combineSkills(liveSources) } : {}),
          inbox,
          ...(skills && !nativeSkills
            ? { tool: kitDefaults.skillRead.name }
            : {}),
        })
      : null;
  const words = wordsOf(spec);
  const inboxCtx = inboxSource({
    inbox,
    reader: () => spec.agent,
    focus: () => spec.focus?.() ?? [],
    ...(spec.chat ? { inline: () => [spec.chat as string] } : {}),
    ...(use
      ? { carry: (entries) => use.carry(entries, spec.turn()?.turn ?? null) }
      : {}),
    text: words,
  });

  const attached = await runtime.attach(spec.conversation, spec.meta, wants);
  undo.push(() => attached.close());
  const resolvers: Resolver[] = parts.flatMap((p) => p.resolvers ?? []);
  const recall = spec.recall ?? kitDefaults.agent.recall;
  const archive = inboxArchive(inbox, {
    reader: spec.agent,
    streams: async () => (await inbox.streams(spec.agent)).map((s) => s.id),
  });
  if (recall)
    resolvers.push(conversationResolver({ archive, kinds: ["inbox:entry"] }));
  const owns: Ownership = {};
  for (const p of parts) Object.assign(owns, p.owns ?? {});

  const { list: listDomains, ...catalogOptions } = kit.calls?.catalog ?? {};
  let catalog: Catalog<TurnScope> | null = null;
  // Writes done in a turn are not done again when it is resumed.
  const receipts = !(spec.receipts ?? kitDefaults.agent.receipts)
    ? undefined
    : createReceipts(kvOf(kit, `${kvAt}receipts`), {
        agent: spec.agent,
        now,
        ...(mounts ? { mountName: mounts.name } : {}),
      });
  const said = given.flatMap(({ by, part }) =>
    part.instructions === undefined ? [] : [{ by, text: part.instructions }],
  );
  const sources: ContextSource[] = [
    ...(said.length ? [instructionsSource(said, () => sync())] : []),
    inboxCtx,
    ...(skills && !nativeSkills
      ? [
          skillsCatalogSource(skills, {
            paths: async (c) => (await opened.engine?.trace(c))?.paths ?? [],
          }),
        ]
      : []),
    ...(listDomains === false
      ? []
      : [
          domainsSource(
            () => domainsNow(),
            (all) =>
              (listDomains ?? domainsText(catalogOptions.prefix))(
                all,
                mounts?.param ?? kitDefaults.mounts.param,
              ),
          ),
        ]),
    ...parts.flatMap((p) => p.sources ?? []),
    ...(share.sources ?? []),
    ...(receipts ? [receipts.source(spec.turn)] : []),
  ];
  if (spec.trace ?? kitDefaults.agent.trace)
    sources.push(
      traceSource({
        read: (c) => opened.engine?.trace(c) ?? Promise.resolve(null),
      }),
    );
  const theEngine = createContext({
    ...spec.context,
    host: attached.host,
    store:
      spec.contextStore ??
      contextStoreOf(kit, spec.conversation) ??
      memoryContextStore(),
    sources,
    owns,
    ...(resolvers.length ? { resolvers } : {}),
    ...(recall
      ? {
          recall: {
            index: kit.index?.() ?? createMemoryIndex(),
            archive,
            // An index of the host's may be one for all.
            ...(runId === null
              ? {}
              : {
                  source: `${contextDefaults.recall.source}/${keySegment(runId)}`,
                }),
          },
        }
      : {}),
    ...(watch.on ? { observe: (e) => watch.context(e) } : {}),
    onRecord: (e) => calls.recorded(e),
  });
  opened.engine = theEngine;

  // Every tool set, each with its scope from the turn, and who gave it.
  const sets: ToolSet[] = [];
  const setFrom = new Map<ToolSet, string>();
  /** The kit's, and what is this run's alone. */
  const ownSets = new Set<ToolSet>();
  const addSet = (set: ToolSet, from: string, own = true) => {
    sets.push(set);
    setFrom.set(set, from);
    if (own) ownSets.add(set);
  };
  if (spec.inboxTools !== false) {
    const prefix = spec.inboxTools?.prefix;
    addSet(
      {
        tools: inboxTools(inbox, {
          ...(prefix ? { prefix } : {}),
          ...(spec.files ? { files: spec.files } : {}),
          text: words,
          ...(use
            ? {
                carry: (entries) =>
                  use.carry(entries, spec.turn()?.turn ?? null),
              }
            : {}),
          answered: spec.answered ?? settleAnswered(leaving(inbox)),
        }),
        scope: inboxScope,
      },
      "inbox",
    );
  }
  for (const { by, part, own } of given)
    for (const set of (part.tools ?? []).map(setOf))
      addSet(set, by, own === true);
  if (skills && !nativeSkills)
    addSet(
      {
        tools: [
          skillReadTool<TurnScope>(skills, {
            given: async (name, turn) =>
              (await use?.given(turn))
                ?.filter((g) => g.doc.name === name)
                .at(-1) ?? null,
          }),
        ],
        scope: (t) => t,
      },
      "skills",
    );
  if (theEngine.tools)
    addSet(
      {
        tools: theEngine.tools,
        scope: (t) => ({ conversation: t.conversation }),
      },
      "context",
    );

  // The one call path: scope, policies, approval, events.
  /** Reading what the turn was given and answering it: no skill takes these away. */
  const always = (name: string) => {
    const set = builtOf.get(name)?.set;
    return (
      !set ||
      set.scope === inboxScope ||
      ["inbox", "skills", "context"].includes(setFrom.get(set) ?? "")
    );
  };
  /** A skill a person asked for holds the turn to the tools it names. */
  const asSkillsAllow: ToolPolicy<TurnScope> = {
    id: "skill-tools",
    async before(call, _tool, turn) {
      if (!use || always(call.tool)) return { allow: true };
      const held = (await use.given(turn)).filter((g) => g.doc.allowedTools);
      const names = held.flatMap((g) => g.doc.allowedTools ?? []);
      if (held.length === 0 || onList(names, call.tool)) return { allow: true };
      return {
        deny: `the skill a person asked for (${held.map((g) => g.doc.name).join(", ")}) does not use this tool; it uses: ${names.join(", ") || "none"}`,
      };
    },
  };
  /** What the run was opened with and may not have any more. */
  const stillIts: ToolPolicy<TurnScope> = {
    id: "run-tools",
    before(call) {
      const t = builtOf.get(call.tool);
      const by = t && setFrom.get(t.set);
      return t &&
        by !== undefined &&
        !["inbox", "skills", "context"].includes(by) &&
        share.taken?.({
          name: call.tool,
          plugin: by,
          effect: t.tool.effect,
          own: ownSets.has(t.set),
        })
        ? { deny: "this tool is not available any more" }
        : { allow: true };
    },
  };
  const policies: ToolPolicy<TurnScope>[] = [
    ...(share.taken ? [stillIts] : []),
    ...(mounts ? [mountPolicy(mounts.param, (tool) => forOne.has(tool))] : []),
    holdWidening(kit.calls?.widening),
    ...(use ? [asSkillsAllow] : []),
    ...(kit.calls?.policies ?? []),
    ...(spec.toolPolicies ?? []),
    // The agent's hold for every run, whatever of its plugins that one has.
    ...agent.given.flatMap((g) => g.part.toolPolicies ?? []),
    ...ownParts.flatMap((p) => p.toolPolicies ?? []),
    ...(share.policies ?? []),
  ];
  /** Who sees what this run does: a plugin that knows of one only, does of the main one. */
  const watching = agent.given.flatMap((g) =>
    runId === null || g.runs ? [g.part] : [],
  );
  const toolObservers = watching.flatMap((p) =>
    p.observe?.tool ? [p.observe.tool] : [],
  );
  const { approve } = share;
  /** Tools it carries by name: a call held in another tool's own is not one to run by itself. */
  const carried = new WeakSet<Tool<TurnScope>>();
  let builtOf = new Map<
    string,
    {
      tool: Tool<unknown>;
      set: ToolSet;
      /** Of a tool used by mount point: it with the parameter, for closed ones too. */
      at?: (tool: Tool<TurnScope>) => Tool<TurnScope>;
    }
  >();
  /** Tools each call of which is for one mount point. */
  let forOne = new Set<string>();
  const ask: Ask<TurnScope> | undefined = approve
    ? async (r) => {
        // One that may not look at the limit would allow it everywhere.
        const unlimited = r.onlyFor !== undefined && !approve.knowsOnlyFor;
        if (unlimited && !r.everyTime)
          live.warn(
            "approve_only_for",
            `a call to ${r.tool.name} can be allowed for good for one thing alone (onlyFor), but \`approve\` does not say that it keeps such grants apart (knowsOnlyFor), so it is asked every time; wrap an approve with wrapApprove, which keeps what it says of itself`,
          );
        const answered = calls.asking(r.call.id);
        let answer: AskAnswer | undefined;
        try {
          answer = await approve({
            kind: "tool",
            agent: spec.agent,
            turn: r.scope,
            tool: r.tool as Tool<unknown>,
            call: r.call,
            ...(mounts && carried.has(r.tool) && builtOf.get(r.tool.name)?.at
              ? { mountParam: mounts.param }
              : {}),
            reason: r.reason,
            ...(r.details === undefined ? {} : { details: r.details }),
            ...(r.everyTime || unlimited ? { everyTime: true as const } : {}),
            ...(r.onlyFor === undefined
              ? {}
              : {
                  onlyFor: {
                    id: r.onlyFor,
                    ...(mounts && r.onlyFor === r.scope.mount
                      ? { name: mounts.name(r.onlyFor) }
                      : {}),
                  },
                }),
            ...(r.further ? { further: true as const } : {}),
            ...(r.apply &&
            agent.applying() &&
            carried.has(r.tool) &&
            keepable(r)
              ? {
                  apply: {
                    id: r.call.id,
                    tool: r.tool.name,
                    input: r.raw,
                    turn: r.scope,
                  },
                }
              : {}),
            signal: r.signal,
          });
          return answer;
        } finally {
          answered(answer);
        }
      }
    : undefined;
  const onEvent = (e: ToolEvent, t = spec.turn()) => {
    calls.tool(e, t?.stream);
    quiet(() => watch.tool(e, t));
    quiet(() => kit.calls?.onEvent?.(e, t));
    for (const o of toolObservers) quiet(() => o(e, t));
  };
  const run = (
    tool: Tool<TurnScope>,
    input: unknown,
    o: {
      signal?: AbortSignal;
      callId?: string;
      /** An allowed call: the turn it was held in. A person said yes to it, so its holds are answered; not those of calls it makes. */
      allowed?: TurnScope;
    } = {},
  ): Promise<CallOutcome> => {
    const turn = o.allowed ?? spec.turn();
    if (!turn) {
      const result = fail("denied", "no turn is running for this call");
      return Promise.resolve({ result, text: resultText(result) });
    }
    try {
      sync();
    } catch (e) {
      const result = fail("internal", e instanceof Error ? e.message : `${e}`);
      return Promise.resolve({ result, text: resultText(result) });
    }
    // The text the runtime reads for this call, for telemetry that keeps it.
    let outer: string | undefined;
    const out = invoke(tool, input, {
      scope: turn,
      ...(o.signal ? { signal: o.signal } : {}),
      ...(o.callId ? { callId: o.callId } : {}),
      policies,
      ...(o.allowed
        ? {
            ask: async (r) =>
              r.call.parent === undefined ? "allow" : ask ? ask(r) : "pending",
          }
        : ask
          ? { ask }
          : {}),
      onEvent: (e) => {
        if (watch.awaitsOutput() && e.kind === "started" && !e.parent)
          outer ??= e.id;
        onEvent(e, o.allowed);
      },
      ...(kit.calls?.spill ? { spill: kit.calls.spill } : {}),
      ...(kit.now ? { now: () => now().getTime() } : {}),
    });
    return watch.awaitsOutput()
      ? out.then((r) => {
          if (outer !== undefined)
            quiet(() => watch.output(outer as string, r.text));
          return r;
        })
      : out;
  };

  /** An allowed call's tool, which runs for the mount point it was allowed for and for no other. */
  const allowedFor = (
    tool: Tool<TurnScope>,
    mount: string | undefined,
  ): Tool<TurnScope> => {
    const { scopeFor } = tool;
    return {
      ...tool,
      scopeFor: (input, scope) => {
        const own = scopeFor?.(input, scope) as TurnScope;
        if (own.mount !== mount)
          throw new ToolFailure(
            "denied",
            `the ${mounts?.param} it was allowed for is not there now`,
          );
        return own;
      },
    };
  };

  /** Run a held call a person allowed, once, in the scope it was made in. */
  const applyHeld: ApplyHeld = async (held, { store, tell }) => {
    const receipt = createReceipts(store, {
      agent: spec.agent,
      now,
      once: true,
    });
    // The tools and the mount points' names are as they are now. When they cannot be read, the call says so.
    quiet(sync);
    const t = builtOf.get(held.tool);
    const { mount } = held.turn;
    // The mount point it was held for, by its name now: whether it was named then, or is open now, is all the same.
    let input = held.input;
    if (t?.at && mounts && mount !== undefined)
      input = { ...(input as object), [mounts.param]: mounts.name(mount) };
    let out: CallOutcome;
    if (t) {
      const tool = scoped(t.tool, t.set, receipt, true);
      out = await run(t.at ? allowedFor(t.at(tool), mount) : tool, input, {
        signal: closing.signal,
        callId: `${held.id}.applied`,
        allowed: held.turn,
      });
    } else {
      const result = fail("not_found", `there is no tool ${held.tool} now`);
      out = { result, text: resultText(result) };
    }
    // Cut off by the close: the next start says what the receipt knows.
    if (
      closing.signal.aborted &&
      !out.result.ok &&
      out.result.error.code === "cancelled"
    )
      return;
    await tell(out);
    await receipt.clear();
  };

  let every = new Map<string, Tool<TurnScope>>();
  let bound: BoundTool[] = [];
  type Domain = {
    name: string;
    about?: string;
    instructions?: string;
    tools: Tool<TurnScope>[];
    /** The mount points its tools can be called for, when they are used by them. */
    mounts?: Set<string>;
  };
  let domainMounts = new Map<string, readonly string[]>();
  /** The domain a discoverable set is of: its own, else its giver's. */
  const domainIn = (domains: Map<string, Domain>, set: ToolSet): Domain => {
    const by = setFrom.get(set) ?? "host";
    const name = set.domain?.name ?? by;
    const about = set.domain?.about ?? given.find((g) => g.by === by)?.about;
    const d = domains.get(name) ?? { name, tools: [] };
    // Of several sets, the first that says what it is about.
    if (about && !d.about) d.about = about;
    domains.set(name, d);
    return d;
  };
  /** Parts told of tools left out, for a field of theirs is called as the parameter: plugin and part. */
  let leftOut = new Map<string, readonly [string, string]>();
  const build = () => {
    const always: Tool<TurnScope>[] = [];
    const domains = new Map<string, Domain>();
    const all = new Map<string, Tool<TurnScope>>();
    const from: typeof builtOf = new Map();
    const one = new Set<string>();
    /** A session needs the catalog for tools that no open mount point has, too. */
    let found = false;
    const out: typeof leftOut = new Map();
    const surface: SurfaceTool[] = [];
    for (const set of sets) {
      const giver = setFrom.get(set) ?? "host";
      const exposure = set.exposure ?? kitDefaults.toolSet.exposure;
      const at = mountsOf(mounts, set, giver);
      let listed = 0;
      for (const own of typeof set.tools === "function"
        ? set.tools()
        : set.tools) {
        if (
          share.allows &&
          !ownSets.has(set) &&
          !share.allows({
            name: own.name,
            plugin: giver,
            effect: own.effect,
          })
        )
          continue;
        if (all.has(own.name))
          throw new Error(`two tools are named ${own.name}`);
        if (at && mounts && hasField(own, mounts.param)) {
          const why = `its input has a field named ${mounts.param}, as the parameter for mount points is`;
          if (giver === "host") throw new Error(`tool ${own.name}: ${why}`);
          const id = `tool:${own.name}`;
          out.set(JSON.stringify([giver, id]), [giver, id]);
          live.plugins.set(giver, id, {
            kind: "tool",
            name: own.name,
            state: "failed",
            reason: "field_clash",
            message: `left out: ${why}`,
          });
          continue;
        }
        const wrap = (tool: Tool<TurnScope>, closed: boolean) =>
          at && mounts
            ? mountedTool(tool, {
                param: mounts.param,
                about: mounts.about,
                as: at.as,
                choices: () => at.choices(own.name, closed),
                carried: exposure === "always",
              })
            : tool;
        const t = wrap(scoped(own, set, receipts), false);
        all.set(own.name, t);
        carried.add(t);
        from.set(own.name, {
          tool: own as Tool<unknown>,
          set,
          // What a person allowed may be run for a mount point that was closed since.
          ...(at ? { at: (tool) => wrap(tool, true) } : {}),
        });
        if (at?.as === "one") one.add(own.name);
        if (watch.on) surface.push(surfaceOf(t, giver, exposure));
        if (exposure === "always") {
          always.push(t);
          continue;
        }
        found = true;
        const open = at?.choices(own.name);
        // One that cannot be called for any is not there to be found.
        if (at?.as === "one" && open?.length === 0) continue;
        listed++;
        const d = domainIn(domains, set);
        d.tools.push(t);
        if (at?.as === "one")
          for (const p of open ?? []) {
            d.mounts ??= new Set();
            d.mounts.add(mountName(p));
          }
      }
      // A set without tools makes no domain.
      if (listed === 0) continue;
      const how =
        typeof set.instructions === "function"
          ? set.instructions()
          : set.instructions;
      if (!how?.trim()) continue;
      const d = domainIn(domains, set);
      d.instructions = [d.instructions, how.trim()]
        .filter(Boolean)
        .join("\n\n");
    }
    if (found && !catalog)
      catalog = toolCatalog({
        ...catalogOptions,
        domains: [...domains.values()],
      });
    else catalog?.setDomains([...domains.values()]);
    const exposed = [...always, ...(catalog?.tools() ?? [])];
    for (const t of catalog?.tools() ?? []) {
      if (all.has(t.name)) throw new Error(`two tools are named ${t.name}`);
      all.set(t.name, t);
      if (watch.on) surface.push(surfaceOf(t, "catalog", "always"));
    }
    if (watch.on) quiet(() => watch.surface(surface));
    every = all;
    builtOf = from;
    for (const [key, [plugin, id]] of leftOut)
      if (!out.has(key)) live.plugins.set(plugin, id, null);
    leftOut = out;
    forOne = one;
    domainMounts = new Map(
      [...domains.values()].flatMap((d) =>
        d.mounts ? [[d.name, [...d.mounts]] as const] : [],
      ),
    );
    bound = exposed.map((tool) => ({
      tool: tool as Tool<unknown>,
      call: (input, o) => run(tool, input, o),
    }));
  };
  /** The change to the mount points the tools were built after. */
  let mountedAt = agent.mountsAt();
  /**
   * Take the mount points as they are now. The tools a session carries stay:
   * they are checked at the call.
   */
  const sync = () => {
    if (!mounts) return;
    agent.readMounts(runId);
    if (mountedAt === agent.mountsAt()) return;
    opened.mounted();
    agent.followMounts();
  };
  opened.mounted = () => {
    const at = agent.mountsAt();
    build();
    mountedAt = at;
  };
  const domainsNow = (): DomainInfo[] => {
    // When they cannot be read, the calls say so.
    quiet(sync);
    return (catalog?.domains() ?? []).map((d) => {
      const at = domainMounts.get(d.name);
      return at ? { ...d, mounts: at } : d;
    });
  };
  build();
  mountedAt = agent.mountsAt();
  await attached.setTools(bound);
  opened.refresh = async () => {
    build();
    await attached.setTools(bound);
  };

  const runObservers = watching.flatMap((p) =>
    p.observe?.run ? [p.observe.run] : [],
  );
  const screens = watching.flatMap((p) => (p.screen ? [p.screen] : []));
  if (screens.length > 1) throw new Error("two plugins give a screen");
  const answer = attached.answer?.bind(attached);
  const describe = attached.describe?.bind(attached);
  const answerQuestion = attached.answerQuestion?.bind(attached);
  const driver = attached.driver(theEngine);
  const unmodel = watch.on
    ? driver.events((e) => quiet(() => watch.driver(e)))
    : () => undefined;
  // What it brings may be needed at once: a server for a mount point only it has open.
  if (runId !== null) agent.followMounts();
  return {
    engine: theEngine,
    driver,
    source: inboxCtx,
    tools: () => bound,
    domains: domainsNow,
    turnPolicies: parts.flatMap((p) => p.turnPolicies ?? []),
    async call(name: string, input: unknown): Promise<CallOutcome> {
      const t = every.get(name);
      if (!t) throw new Error(`no tool ${name}`);
      return run(t, input);
    },
    ...(answer ? { answer } : {}),
    ...(describe ? { describe } : {}),
    ...(answerQuestion ? { answerQuestion } : {}),
    ...(screens[0] ? { screen: screens[0] } : {}),
    calls,
    applyHeld,
    async skills() {
      const out = new Map<string, SkillListing>();
      // A live one whose name is taken is not to be had by it.
      for (const { source, by } of [...skillSources, ...liveSources])
        for (const m of await source.list())
          if (!out.has(m.name))
            out.set(m.name, {
              ...m,
              invocation: m.invocation ?? "both",
              source: by,
            });
      return [...out.values()];
    },
    ...(use ? { carry: use.carry } : {}),
    observeRun: (e: RunEvent) => {
      // Its calls end after everyone heard that the turn does.
      if (e.kind === "turn_ending") queueMicrotask(() => calls.turnEnded());
      quiet(() => watch.run(e));
      for (const o of runObservers) quiet(() => o(e, runId));
    },
    bindRun: (r: Run) => watch.bind(r),
    /** Its calls that go on by themselves are told to end. */
    stop() {
      closing.abort();
      unmodel();
    },
    async close() {
      for (const p of [...ownParts].reverse())
        await p.close?.().catch(() => undefined);
      await attached.close();
      await theEngine.flush().catch(() => undefined);
      agent.conversations.delete(opened);
      calls.close();
      quiet(() => watch.close());
    },
  };
}

/** Build one participant's parts on the kit's runtime: an agent's, and one conversation on them. */
export const assemble = async (
  kit: KitOptions,
  spec: AssembleSpec,
): Promise<Assembled> => (await assembleAgent(kit, spec)).assembled;

/** The same, with what other conversations on these parts need. `hub`: absent, there are none. */
async function assembleAgent(
  kit: KitOptions,
  spec: AssembleSpec,
  hub?: Hub,
  /** The main run's part of them. */
  shareOf: (agent: AgentParts) => Partial<Share> = () => ({}),
) {
  if (kit.store) checkKv(kit.store);
  await refuseOldKeys(kit, spec);
  const watch = watchAgent(kit.telemetry, {
    agent: spec.agent,
    conversation: spec.conversation,
  });
  const agent = await openParts(
    kit,
    spec,
    watch,
    hub ?? {
      turns: () => {
        const t = spec.turn();
        return t ? [t] : [];
      },
      report: () => undefined,
    },
  );
  const { live } = agent;
  const { calls, applyHeld, stop, close, ...own } = await openConversation(
    kit,
    spec,
    agent,
    watch,
    { ...wholeOf(kit, agent), ...shareOf(agent) },
  );
  agent.listen();
  const assembled: Assembled = {
    ...own,
    mountsChanged: agent.mountsChanged,
    hooks: agent.hooks,
    ...(agent.agentPerMinute === undefined
      ? {}
      : { agentPerMinute: agent.agentPerMinute }),
    classify: agent.classify,
    activity: () => ({ calls: calls.activity(), ...live.activity() }),
    cancel: live.cancel,
    cancelIn: live.cancelIn,
    reconnect: live.plugins.reconnect,
    reconnectIn: live.reconnectIn,
    login: live.plugins.login,
    completeLogin: live.plugins.completeLogin,
    logout: live.plugins.logout,
    loginIn: live.loginIn,
    completeLoginIn: live.completeLoginIn,
    logoutIn: live.logoutIn,
    fetch: live.plugins.fetch,
    fetchIn: live.fetchIn,
    trustSubject: live.plugins.trustSubject,
    trust: live.plugins.trust,
    untrust: live.plugins.untrust,
    trustSubjectIn: live.trustSubjectIn,
    trustIn: live.trustIn,
    untrustIn: live.untrustIn,
    on: live.on,
    plugins: () => live.plugins.list(),
    mayWrite: agent.mayWrite,
    observeLink: (l) => watch.link(l),
    start: () => agent.start(applyHeld),
    async close() {
      agent.stop();
      stop();
      await agent.closeParts();
      await close();
      live.close();
      // What it recorded is stored or sent, within a bound: a slow sink does not hold the close.
      if (kit.telemetry) await flushed(kit.telemetry);
    },
  };
  return { assembled, agent, applyHeld };
}

/** What a post answers in another run's stream is that run's to be done with. */
const leaving = (inbox: Inbox): Pick<Inbox, "done"> => ({
  async done(...of) {
    try {
      await inbox.done(...of);
    } catch (e) {
      if (!(e instanceof InboxError && e.code === "denied")) throw e;
    }
  },
});

/** Each bridge's part of the host's secret storage. */
const secretsOf = (all: SecretStore, agent: string) => (bridge: string) => {
  const at = `${keySegment(agent)}/bridge/${keySegment(bridge)}/`;
  return {
    get: (k: string) => all.get(at + k),
    set: (k: string, v: unknown) => all.set(at + k, v),
  };
};

const flushed = (t: Telemetry): Promise<void> => {
  let timer: ReturnType<typeof setTimeout> | undefined;
  return Promise.race([
    t.flush().catch(() => undefined),
    new Promise<void>((r) => {
      timer = setTimeout(r, kitDefaults.telemetry.flushMs);
    }),
  ]).finally(() => clearTimeout(timer));
};

const isLive = (e: SkillEntry) => "list" in e && e.live === true;

/** A part's skills as one source: skills written in place, and sources. */
function skillsOf(entries: readonly SkillEntry[]): SkillSource {
  const inline = entries.filter((e): e is SkillInput => !("list" in e));
  const sources = entries.filter((e): e is SkillSource => "list" in e);
  return combineSkills([
    ...(inline.length ? [{ source: inlineSkills(inline) }] : []),
    ...sources.map((source) => ({ source })),
  ]);
}

/** The givers' instructions, first in every session's opening, one block each. */
function instructionsSource(
  said: readonly { by: string; text: Instructions }[],
  /** What they are of is read first. */
  sync: () => void,
): ContextSource {
  return {
    id: "instructions",
    async blocks() {
      // What is said of others is said all the same; the calls tell what is wrong.
      quiet(sync);
      const out = [];
      for (const [i, s] of said.entries()) {
        const text = typeof s.text === "string" ? s.text : await s.text();
        // One giver may say two things: to all runs, and to this one.
        const before = said.slice(0, i).filter((x) => x.by === s.by).length;
        if (text.trim())
          out.push({
            id: `instructions.${s.by}${before ? `.${before + 1}` : ""}`,
            source: "instructions",
            delivery: "stable" as const,
            priority: 1000 - i,
            text,
          });
      }
      return out;
    },
  };
}

/** A single tool runs on the turn's own scope. */
const setOf = (e: ToolEntry): ToolSet =>
  "run" in e ? { tools: [e], scope: (t: TurnScope) => t } : e;

/** The inbox tools' scope from the turn: for tools built on `@rien7/agent/inbox`. */
export const inboxScope = (t: TurnScope) => ({
  reader: t.agent,
  turn: t.turn,
  ...(t.stream === undefined ? {} : { stream: t.stream }),
  ...(t.run === undefined ? {} : { run: t.run }),
});

export interface AgentOptions extends KitOptions, Capabilities {
  /** Its member id in the inbox. */
  id: string;
  /** Its context conversation. Default: kitDefaults.agent.conversation(id). */
  conversation?: string;
  plugins?: readonly AgentPlugin[];
  /** Places some of its plugins are used at, each with what is its own there: their tools say which one a call is for. */
  mounts?: Mounts;
  /** A stream it is texted in (chat mode); absent: every stream through the inbox view. */
  chat?: string;
  /** The inbox tools; false: none. */
  inboxTools?: false | { prefix?: string };
  /** What it is told about the inbox (a turn's text, notices, the reminder, other agents' messages), over `inboxText(prefix)`. */
  inboxText?: Partial<InboxText>;
  /** What follows when a post answers entries of other streams (`message_post` answers). Default: they are done (`settleAnswered`). */
  answered?: NonNullable<InboxToolsOptions["answered"]>;
  /**
   * The other sides it talks to. While it runs, the kit keeps those with
   * `connect` connected (`runBridges`), with their places in its store under
   * `kv/<agent>/bridge/<id>/`. Sending is `Agent.sync`.
   */
  bridges?: readonly Bridge[];
  /** How they are run. */
  bridging?: Pick<RunBridgesOptions, "reconnectMs" | "closeMs" | "onError">;
  /**
   * With `bridges`, what keeps its conversations with other agents in
   * bounds (`agentPeers()`) is installed by itself. One of your own among
   * `plugins` takes its place; `false`: none, so they have no budget.
   */
  agentPeers?: false;
  /** Whom it may write to in outside chats. Default: `contacts` when it has bridges or a plugin that knows some, else `anyone`. */
  writesTo?: WritesTo;
  /** Files the agent sends and opens; `open` also brings images to the runtime unless `run.image` is given. */
  files?: InboxFiles;
  /** Recall over its streams and plugins' resolvers. Default: kitDefaults.agent.recall. */
  recall?: boolean;
  /** The runtime trace as opening context. Default: kitDefaults.agent.trace. */
  trace?: boolean;
  /**
   * How its context is packed and when its session is replaced, over the
   * engine's defaults: limits, shares, policy, renderer, required sources.
   * Its own: agents it spawns take theirs from their own options.
   */
  context?: ContextTuning;
  /** Receipts for writes within a turn. Default: kitDefaults.agent.receipts. */
  receipts?: boolean;
  runStore?: RunStore;
  wake?: Partial<WakePolicy>;
  /** Turn policies after the plugins' (which always come first); default: an answer reminder, transient retries. */
  turnPolicies?: readonly TurnPolicy[];
  /** Passed to the runtime when it is attached (a profile's `session`, say). */
  meta?: AttachMeta;
  /** Tool policies for this agent only, after the kit's (`calls.policies`). */
  toolPolicies?: readonly ToolPolicy<TurnScope>[];
  /**
   * Runs beside the main one, each with a context, a session and a wake of its
   * own for the streams that are its (`Runs`). They share the inbox and the
   * plugins; one has only what it is given by name. The main run may read and
   * write everywhere. Absent: one run, for every stream.
   */
  runs?: Runs;
  /** Anything else for the run (of every run, but for `onApproval`: the main one's). */
  run?: Partial<
    Omit<
      RunOptions,
      | "reader"
      | "conversation"
      | "inbox"
      | "engine"
      | "driver"
      | "source"
      | "chat"
      | "store"
      | "wake"
      | "policies"
    >
  >;
}

/** One of an agent's runs, while it is open. */
export interface AgentRun {
  /** Null: the main one. */
  id: string | null;
  conversation: string;
  run: Run;
  engine: ContextEngine;
  tools(): readonly BoundTool[];
  domains(): DomainInfo[];
}

export interface Agent {
  id: string;
  /** Of its main run, as `run`, `engine`, `tools()` and `domains()` are. */
  conversation: string;
  inbox: Inbox;
  run: Run;
  engine: ContextEngine;
  /** Its rules for other agents, the default's or yours: `attention(member)` lets a parked conversation go on. Null: none installed. */
  peers: AgentPeers | null;
  /** The tools its sessions carry now. */
  tools(): readonly BoundTool[];
  /** The tools its sessions do not carry, by domain (`ToolSet.domain`): what they are told of them. */
  domains(): DomainInfo[];
  /**
   * The mount points (`AgentOptions.mounts`), or what a plugin has at one,
   * are not what they were: resolves once they are taken, an MCP server
   * started for a new one included (or told as failed: `plugins()`). Not
   * needed for what opens and closes: that is read at every turn and call.
   */
  mountsChanged(): Promise<void>;
  /** Its runs that are open, the main one first. */
  runs(): AgentRun[];
  /** Open one of its other runs (`AgentOptions.runs`), if it is not. With `max` open it waits for one of them to be idle. Rejects when it cannot be opened. It closes when idle, as one that was opened by itself. */
  openRun(id: string): Promise<AgentRun>;
  /** Close a run and delete what is kept of it: its record, its context, what the kit and its plugins keep for it, its own stream. Its other streams are the host's. */
  forgetRun(id: string): Promise<void>;
  /**
   * `runs.of` or `runs.spec` would answer otherwise now: take it. A run whose
   * spec is not the same is opened anew once its turn is over; a tool taken
   * from it is refused at once. Functions in a spec are the same only when they
   * are the same object.
   */
  runsChanged(): Promise<void>;
  /** Call any of its tools as the current turn (tests, or another binding): the same path as the runtime's. `run`: as that run's, which is opened for it. */
  call(
    name: string,
    input: unknown,
    options?: { run?: string },
  ): Promise<CallOutcome>;
  /** Answer a runtime permission request `approve` left pending (when the runtime can). */
  answer(requestId: string, decision: RuntimeDecision): Promise<void>;
  /** Send what is due through its bridges, and tell them what it read (`inbox.sync`, with itself as `reader`): the host's to call, after a turn or as often as it likes. */
  sync(options?: { limit?: number }): Promise<SyncResult>;
  start(): Promise<void>;
  /** `forget`: what it was at is over, so no turn of it comes again at the next start (`Run.close`). */
  close(options?: { forget?: boolean }): Promise<void>;
  /** What it is doing now, the agents it spawned included. Closed: nothing. */
  activity(): Activity;
  /** How each of its bridges with an inbound side stands with its platform: connecting, connected, down since when and why (`bridge` events tell each change). Not started, or closed: none. */
  links(): BridgeLink[];
  /** Try a bridge that is `down` again now, instead of at its `retryAt`. False: nothing was waiting. */
  retryBridge(bridge: string): boolean;
  /** Its plugins and how each of their parts stands (`plugin` events tell each change). */
  plugins(): PluginStatus[];
  /**
   * Its skills as they are now, with who gave each and on what terms. Those
   * whose `invocation` is not `model` a person may ask for: the host puts
   * `data.skill` (`SkillRequest`) on the entry they write.
   */
  skills(): Promise<SkillListing[]>;
  /**
   * Connect to a part `plugins()` lists as `reconnectable` now (an MCP
   * server that failed, say), instead of when it is next tried. One that is
   * connected is left as it is. `agent`: whose part it is, when it is told of
   * by one of `workers`.
   */
  reconnect(
    part: PartRef,
    options?: { agent?: string },
  ): Promise<ReconnectOutcome>;
  /**
   * Begin a person's login to a part `plugins()` lists as `loginable` (an
   * MCP server that `needs_login`): they open `url`, and what it leads them
   * back to goes to `completeLogin`. For the host to call, because a person
   * asked: signing in widens what the agent may do. No tool can, nor a plugin
   * through an agent it spawned. Rejects with a `LoginError`. `agent`: as for
   * `reconnect`.
   */
  login(
    part: PartRef,
    options?: LoginOptions & { agent?: string },
  ): Promise<LoginStart>;
  /**
   * Complete a login of this `state`: `callback` is the address the browser
   * was sent back to, as the host received it or a person pasted it, or the
   * code alone. Resolves once the login is stored. Rejects with a
   * `LoginError`; after `mismatch` and `failed` it can be tried again.
   */
  completeLogin(state: string, callback: string): Promise<void>;
  /** Delete a part's stored login, for everyone with that store. It is not revoked at its provider. */
  logout(part: PartRef, options?: { agent?: string }): Promise<void>;
  /**
   * Requests of the host's own to the server of a part `plugins()` lists as
   * `fetchable` (an MCP server over HTTP): to its origin alone, with its
   * configured headers and its stored login, refreshed as a connection's is.
   * A path is of the server's URL. The token is never the host's to see, and
   * no tool can have this, nor a plugin through an agent it spawned. Each
   * request rejects with a `ServerFetchError`; `needs_login`: begin one
   * (`login`). `agent`: as for `reconnect`.
   */
  serverFetch(part: PartRef, options?: { agent?: string }): ServerFetch;
  /**
   * What a part `plugins()` lists as `trustable` (a stdio server) would run,
   * read off the disk now: for the host to show a person. Arguments are as
   * they would be run, so what the host put into them is there. `agent`: as
   * for `reconnect`.
   */
  trustSubject(
    part: PartRef,
    options?: { agent?: string },
  ): Promise<TrustSubject>;
  /**
   * Approve what a part runs, as the person saw it (`hash`, of
   * `trustSubject`): it is started, or `idle` where its tools are known. For
   * the host to call, because a person did: no tool can, nor a plugin through
   * an agent it spawned. Rejects with a `TrustError`; `changed`: it is not
   * what they saw any more.
   */
  trust(
    part: PartRef,
    approval: TrustOptions,
    options?: { agent?: string },
  ): Promise<void>;
  /** Revoke the approval of what a part runs, and of what it would run now, for everyone with that store: it is stopped, and its tools are gone. */
  untrust(part: PartRef, options?: { agent?: string }): Promise<void>;
  /**
   * Cancel work `activity()` lists: an item of `work`, `background` or
   * `tasks`, as it is listed. One of `tasks` is the runtime's: it is asked to
   * stop it, where its driver can. `by`: who does
   * (a person, or the host itself). It is their act, not the agent's: no tool
   * policy sees it. Resolves once the cancel is recorded; the item is listed
   * as `stopping` until the work has stopped. Rejects when it could not be
   * done or recorded.
   */
  cancel(work: AnyWork, options?: AgentCancelOptions): Promise<CancelOutcome>;
  /**
   * Every change to `activity()`, and its run's other events. What an agent
   * it spawned does comes as `worker` events, so what is not one is its own.
   * A throwing listener is ignored.
   */
  on(listener: (e: AgentEvent) => void): () => void;
}

/** An agent: a participant with its own run, and more of them where the host gives some (`runs`). */
export async function createAgent(options: AgentOptions): Promise<Agent> {
  const bridges = options.bridges ?? [];
  if (new Set(bridges.map((b) => b.id)).size < bridges.length)
    throw new Error("two bridges have one id");
  const plugins = [...(options.plugins ?? [])];
  let peers = plugins.find(isAgentPeers) ?? null;
  if (options.agentPeers === false) {
    if (peers) throw new Error("`agentPeers: false`, and one among `plugins`");
  } else if (options.bridges && !peers) {
    peers = agentPeers();
    plugins.push(peers);
  }
  const conversation =
    options.conversation ?? kitDefaults.agent.conversation(options.id);
  const main = lateRun({ agent: options.id, conversation, run: null });
  /** The other runs; null: it can have none. */
  let others: OtherRuns | null = null;
  const given = options.approve;
  const o: AgentOptions = given
    ? {
        ...options,
        approve: wrapApprove(given, async (r) => {
          // A call of another run's, or of a worker of its.
          const run = r.run ?? r.turn?.run;
          if (run !== undefined)
            return others ? others.approve(run, r) : ("deny" as const);
          // "Deny and stop" stops this agent's turn, unless whoever routes the request stops something else.
          return given(r.stop ? r : { ...r, stop: main.stop });
        }),
      }
    : options;
  if (o.runs && (o.runStore || o.contextStore) && !o.store && !o.kv)
    throw new Error(
      "`runStore` and `contextStore` have no place for the records of an agent's other runs (`runs`), which would be lost with the process: give `store`, or `kv`",
    );
  const words = wordsOf(o);
  let agent: AgentParts | null = null;
  const report = (error: string) => agent?.live.tell({ kind: "error", error });
  const viewed: { inbox?: Inbox } = {};
  const {
    assembled: a,
    agent: parts,
    applyHeld,
  } = await assembleAgent(
    o,
    {
      agent: o.id,
      conversation,
      plugins,
      own: capabilitiesOf(o),
      ...(o.mounts ? { mounts: o.mounts } : {}),
      turn: main.turn,
      background: main.background,
      ...(o.toolPolicies ? { toolPolicies: o.toolPolicies } : {}),
      ...(o.meta ? { meta: o.meta } : {}),
      focus: main.focus,
      ...(o.chat ? { chat: o.chat } : {}),
      ...(o.inboxTools === undefined ? {} : { inboxTools: o.inboxTools }),
      ...(o.inboxText ? { inboxText: o.inboxText } : {}),
      poke() {
        main.poke();
        others?.poke();
      },
      ...(o.bridges ? { bridges: o.bridges } : {}),
      ...(o.writesTo ? { writesTo: o.writesTo } : {}),
      ...(o.answered ? { answered: o.answered } : {}),
      ...(o.files ? { files: o.files } : {}),
      ...(o.recall === undefined ? {} : { recall: o.recall }),
      ...(o.trace === undefined ? {} : { trace: o.trace }),
      ...(o.context ? { context: o.context } : {}),
      ...(o.receipts === undefined ? {} : { receipts: o.receipts }),
    },
    {
      turns: () =>
        [main.turn(), ...(others?.turns() ?? [])].filter((t) => t !== null),
      ...(o.runs ? { runs: o.runs } : {}),
      report,
    },
    (p) => {
      agent = p;
      if (!o.runs) return {};
      viewed.inbox = runView(p.inbox, {
        agent: o.id,
        run: null,
        of: p.runOf,
        turn: () => main.turn()?.turn,
      });
      return { inbox: viewed.inbox };
    },
  );
  const counts = o.runs ? (o.run?.counts ?? wakeCounts()) : undefined;
  const mainStore =
    o.runStore ??
    // The id is the whole rest of the key, so nothing can run into it.
    (o.store ? kvRunStore(o.store, `run/${o.id}`) : undefined);
  const driven = driveRun({
    options: o,
    conversation,
    late: main,
    inbox: viewed.inbox ?? o.inbox,
    parts: a,
    agent: a,
    words,
    chat: o.chat,
    approve: o.approve,
    onApproval: o.run?.onApproval,
    ...(counts ? { counts } : {}),
    store:
      mainStore && o.runs
        ? ownTurns(mainStore, {
            inbox: o.inbox,
            agent: o.id,
            run: null,
            of: parts.runOf,
          })
        : mainStore,
  });
  const theRun = driven.run;
  if (o.runs && counts)
    others = otherRuns({
      options: o,
      runs: o.runs,
      conversation,
      given,
      agent: parts,
      parts: a,
      words,
      counts,
      report: (e) => report(e instanceof Error ? e.message : String(e)),
      open: (spec, share, watch) =>
        openConversation(o, spec, parts, watch, share),
    });
  let bridging: RunningBridges | null = null;
  const listeners = new Set<(e: AgentEvent) => void>();
  const onLink = (link: BridgeLink) => {
    quiet(() => a.observeLink(link));
    for (const l of [...listeners]) l({ kind: "bridge", link });
  };
  let closed = false;
  const runOfMain: AgentRun = {
    id: null,
    conversation,
    run: theRun,
    engine: a.engine,
    tools: a.tools,
    domains: a.domains,
  };
  const noRuns = () => new Error("this agent has no other runs (`runs`)");
  return {
    id: o.id,
    conversation,
    inbox: o.inbox,
    run: theRun,
    engine: a.engine,
    peers,
    tools: a.tools,
    domains: a.domains,
    mountsChanged: a.mountsChanged,
    runs: () => [runOfMain, ...(others?.open() ?? [])],
    async openRun(id) {
      if (!others) throw noRuns();
      return others.openRun(id);
    },
    async forgetRun(id) {
      if (!others) throw noRuns();
      await others.forget(id);
    },
    async runsChanged() {
      parts.forgetLost();
      main.poke();
      await others?.changed();
    },
    async call(name, input, { run } = {}) {
      if (run === undefined) return a.call(name, input);
      if (!others) throw noRuns();
      return others.call(run, name, input);
    },
    async start() {
      await parts.start(async (held, how) => {
        if (held.turn.run === undefined) return applyHeld(held, how);
        if (others) return others.apply(held.turn.run, held, how);
        await gone(held, how);
      });
      await others?.recount();
      await theRun.start();
      // Last: what comes in finds the plugins' hooks, and a run to wake.
      if (closed) return;
      others?.start();
      bridging ??= runBridges({
        ...o.bridging,
        onLink,
        inbox: o.inbox,
        bridges,
        kv: (id) => {
          const kv = kvOf(o, `${keySegment(o.id)}/bridge/${keySegment(id)}`);
          return { get: (k) => kv.get(k), set: (k, v) => kv.put(k, v) };
        },
        ...(o.secrets ? { secrets: secretsOf(o.secrets, o.id) } : {}),
        ...a.hooks,
        // Its bridges are its own: their account speaks for it.
        self: o.id,
      });
    },
    sync: (options) => o.inbox.sync(bridges, { ...options, reader: o.id }),
    async answer(requestId, decision) {
      const run = driven.asks(requestId) ? undefined : others?.asked(requestId);
      await (run ?? driven).answer(requestId, decision);
    },
    async close(options) {
      closed = true;
      await bridging?.close();
      await others?.close(options);
      await driven.close(options);
      await a.close();
    },
    links: () => (closed ? [] : (bridging?.links() ?? [])),
    retryBridge: (bridge) => !closed && (bridging?.retry(bridge) ?? false),
    plugins: () => a.plugins(),
    skills: () => a.skills(),
    reconnect: async (part, { agent } = {}) =>
      closed
        ? "not_found"
        : agent !== undefined && agent !== o.id
          ? a.reconnectIn(agent, part)
          : a.reconnect(part),
    login: async (part, { agent, ...options } = {}) => {
      if (closed) throw new LoginError("not_found", "the agent is closed");
      return agent !== undefined && agent !== o.id
        ? a.loginIn(agent, part, options)
        : a.login(part, options);
    },
    completeLogin: async (state, callback) => {
      if (closed) throw new LoginError("not_found", "the agent is closed");
      try {
        await a.completeLogin(state, callback);
      } catch (e) {
        if (!(e instanceof LoginError) || e.reason !== "not_found") throw e;
        await a.completeLoginIn(state, callback);
      }
    },
    logout: async (part, { agent } = {}) => {
      if (closed) throw new LoginError("not_found", "the agent is closed");
      await (agent !== undefined && agent !== o.id
        ? a.logoutIn(agent, part)
        : a.logout(part));
    },
    serverFetch:
      (part, { agent } = {}) =>
      async (url, init) => {
        if (closed)
          throw new ServerFetchError("not_found", "the agent is closed");
        return agent !== undefined && agent !== o.id
          ? a.fetchIn(agent, part, url, init)
          : a.fetch(part, url, init);
      },
    trustSubject: async (part, { agent } = {}) => {
      if (closed) throw new TrustError("not_found", "the agent is closed");
      return agent !== undefined && agent !== o.id
        ? a.trustSubjectIn(agent, part)
        : a.trustSubject(part);
    },
    trust: async (part, approval, { agent } = {}) => {
      if (closed) throw new TrustError("not_found", "the agent is closed");
      await (agent !== undefined && agent !== o.id
        ? a.trustIn(agent, part, approval)
        : a.trust(part, approval));
    },
    untrust: async (part, { agent } = {}) => {
      if (closed) throw new TrustError("not_found", "the agent is closed");
      await (agent !== undefined && agent !== o.id
        ? a.untrustIn(agent, part)
        : a.untrust(part));
    },
    activity: () => ({
      agent: o.id,
      conversation,
      ...theRun.activity(),
      ...a.activity(),
      ...(others ? { runs: closed ? [] : others.states() } : {}),
    }),
    cancel: async (work, { agent, ...how } = {}) =>
      closed
        ? "not_found"
        : agent !== undefined && agent !== o.id
          ? a.cancelIn(agent, work, how)
          : "plugin" in work
            ? a.cancel(work, how)
            : (others?.cancel(work, how, theRun) ?? theRun.cancel(work, how)),
    on: (listener) => {
      const tell = (e: AgentEvent) => quiet(() => listener(e));
      listeners.add(tell);
      const offs = [
        theRun.on(tell),
        a.on(tell),
        () => void listeners.delete(tell),
      ];
      return () => {
        for (const off of offs) off();
      };
    },
  };
}

/** The capabilities among some options (an agent's, a profile's). */
export function capabilitiesOf(o: Capabilities): Capabilities {
  return {
    ...(o.instructions === undefined ? {} : { instructions: o.instructions }),
    ...(o.skills ? { skills: o.skills } : {}),
    ...(o.tools ? { tools: o.tools } : {}),
    ...(o.mcp ? { mcp: o.mcp } : {}),
    ...(o.deny ? { deny: o.deny } : {}),
    ...(o.sources ? { sources: o.sources } : {}),
    ...(o.resolvers ? { resolvers: o.resolvers } : {}),
  };
}

/** Several sets of capabilities as one, in order. */
export function mergeCapabilities(
  ...all: readonly (Capabilities | undefined)[]
): Capabilities {
  const out: Record<string, unknown[]> = {};
  const said: Instructions[] = [];
  for (const c of all) {
    if (!c) continue;
    if (c.instructions !== undefined) said.push(c.instructions);
    for (const k of LISTS)
      if (c[k]) out[k] = [...(out[k] ?? []), ...(c[k] as readonly unknown[])];
  }
  const merged = out as Capabilities;
  if (said.length === 1) merged.instructions = said[0] as Instructions;
  else if (said.length > 1)
    merged.instructions = async () =>
      (await Promise.all(said.map((x) => (typeof x === "string" ? x : x()))))
        .filter((t) => t.trim())
        .join("\n\n");
  return merged;
}

const LISTS = [
  "skills",
  "tools",
  "mcp",
  "deny",
  "sources",
  "resolvers",
] as const;
