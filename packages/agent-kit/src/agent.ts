/**
 * Assembling a participant: plugins' parts, the inbox (always: an agent is
 * a member of streams), recall and the trace, on an attached runtime.
 */

import {
  type ContextEngine,
  type ContextStore,
  createContext,
  memoryContextStore,
  type Ownership,
} from "@rien7/agent-context";
import type { ContextSource, Resolver } from "@rien7/agent-context/core";
import {
  conversationResolver,
  traceSource,
} from "@rien7/agent-context/sources";
import {
  type Inbox,
  type InboxItem,
  type InboxText,
  inboxArchive,
  inboxSource,
  inboxText,
  inboxTools,
} from "@rien7/agent-inbox";
import { createMemoryIndex, type SearchIndex } from "@rien7/agent-index";
import {
  answerReminder,
  createRun,
  type Run,
  type RunEvent,
  type RunOptions,
  type RunStore,
  retryTransient,
  type TurnPolicy,
  type WakeClass,
  type WakePolicy,
} from "@rien7/agent-run";
import { type CallOutcome, invoke } from "@rien7/agent-tools";
import type {
  AgentPlugin,
  Assembled,
  AssembleSpec,
  BoundTool,
  PluginContext,
  PluginParts,
  RuntimeAdapter,
  ToolSet,
  TurnScope,
} from "./types.ts";

export interface KitOptions {
  inbox: Inbox;
  runtime: RuntimeAdapter;
  /** A context store per conversation; default in memory. */
  contextStore?: (conversation: string) => ContextStore;
  /** The recall index; default in memory. */
  index?: () => SearchIndex;
  now?: () => Date;
}

/** Build one participant's parts on the kit's runtime. */
export async function assemble(
  kit: KitOptions,
  spec: AssembleSpec,
): Promise<Assembled> {
  const { inbox } = kit;
  const now = kit.now ?? (() => new Date());
  const ctx: PluginContext = {
    agent: spec.agent,
    conversation: spec.conversation,
    inbox,
    runtime: spec.runtime ?? kit.runtime,
    now,
    turn: spec.turn,
    assemble: (s) => assemble(kit, s),
  };
  const parts: PluginParts[] = [];
  for (const p of spec.plugins ?? []) {
    try {
      parts.push(await p.setup(ctx));
    } catch (e) {
      throw new Error(
        `plugin ${p.name}: ${e instanceof Error ? e.message : e}`,
      );
    }
  }

  const words: InboxText = inboxText(
    spec.inboxTools === false ? "" : (spec.inboxTools?.prefix ?? ""),
  );
  const inboxCtx = inboxSource({
    inbox,
    reader: () => spec.agent,
    focus: () => spec.focus?.() ?? [],
    ...(spec.chat ? { inline: () => [spec.chat as string] } : {}),
    text: words,
  });

  const attached = await (spec.runtime ?? kit.runtime).attach(
    spec.conversation,
    spec.meta,
  );
  const resolvers: Resolver[] = parts.flatMap((p) => p.resolvers ?? []);
  const recall = spec.recall ?? true;
  const archive = inboxArchive(inbox, {
    reader: spec.agent,
    streams: async () => (await inbox.streams(spec.agent)).map((s) => s.id),
  });
  if (recall)
    resolvers.push(conversationResolver({ archive, kinds: ["inbox:entry"] }));
  const owns: Ownership = {};
  for (const p of parts) Object.assign(owns, p.owns ?? {});

  let engine: ContextEngine | null = null;
  const sources: ContextSource[] = [
    inboxCtx,
    ...parts.flatMap((p) => p.sources ?? []),
  ];
  if (spec.trace ?? true)
    sources.push(
      traceSource({
        read: (c) => (engine ? engine.trace(c) : Promise.resolve(null)),
      }),
    );
  const theEngine = createContext({
    host: attached.host,
    store:
      spec.contextStore ??
      kit.contextStore?.(spec.conversation) ??
      memoryContextStore(),
    sources,
    owns,
    ...(resolvers.length ? { resolvers } : {}),
    ...(recall
      ? { recall: { index: kit.index?.() ?? createMemoryIndex(), archive } }
      : {}),
  });
  engine = theEngine;

  // Every tool set, each with its scope from the turn.
  const sets: ToolSet[] = [];
  if (spec.inboxTools !== false)
    sets.push({
      tools: inboxTools(inbox, {
        ...(spec.inboxTools?.prefix ? { prefix: spec.inboxTools.prefix } : {}),
      }),
      scope: inboxScope,
    });
  for (const p of parts) sets.push(...(p.tools ?? []));
  if (theEngine.tools)
    sets.push({
      tools: theEngine.tools,
      scope: (t) => ({ conversation: t.conversation }),
    });
  const tools: BoundTool[] = [];
  const names = new Set<string>();
  for (const set of sets)
    for (const tool of set.tools) {
      if (names.has(tool.name))
        throw new Error(`two tools are named ${tool.name}`);
      names.add(tool.name);
      tools.push({
        tool,
        scope: () => {
          const t = spec.turn();
          return t ? set.scope(t) : null;
        },
      });
    }
  await attached.setTools(tools);

  const classifiers = parts.flatMap((p) => (p.classify ? [p.classify] : []));
  return {
    engine: theEngine,
    driver: attached.driver(theEngine),
    source: inboxCtx,
    tools,
    classify: (item) => {
      for (const c of classifiers) {
        const r = c(item);
        if (r !== undefined) return r;
      }
      return undefined;
    },
    policies: parts.flatMap((p) => p.policies ?? []),
    async call(name, input): Promise<CallOutcome> {
      const b = tools.find((x) => x.tool.name === name);
      if (!b) throw new Error(`no tool ${name}`);
      const scope = b.scope();
      if (scope === null) throw new Error("no turn is running");
      return invoke(b.tool, input, { scope });
    },
    async start() {
      for (const p of parts) await p.start?.();
    },
    async close() {
      for (const p of [...parts].reverse())
        await p.close?.().catch(() => undefined);
      await attached.close();
    },
  };
}

const inboxScope = (t: TurnScope) => ({
  reader: t.agent,
  turn: t.turn,
  ...(t.stream === undefined ? {} : { stream: t.stream }),
});

export interface AgentOptions extends KitOptions {
  /** Its member id in the inbox. */
  id: string;
  /** Its context conversation; default `agent:<id>`. */
  conversation?: string;
  plugins?: readonly AgentPlugin[];
  /** A stream it is texted in (chat mode); absent: every stream through the inbox view. */
  chat?: string;
  inboxTools?: false | { prefix?: string };
  recall?: boolean;
  trace?: boolean;
  runStore?: RunStore;
  wake?: Partial<WakePolicy>;
  /** Turn policies; default: the plugins', an answer reminder, transient retries. */
  policies?: readonly TurnPolicy[];
  /** Anything else for the run. */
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

export interface Agent {
  id: string;
  conversation: string;
  inbox: Inbox;
  run: Run;
  engine: ContextEngine;
  /** Every tool its sessions get. */
  tools: readonly BoundTool[];
  /** Call a tool as the current turn (tests, or another binding). */
  call(name: string, input: unknown): Promise<CallOutcome>;
  start(): Promise<void>;
  close(): Promise<void>;
  on(listener: (e: RunEvent) => void): () => void;
}

/** An agent: a participant with its own run. */
export async function createAgent(o: AgentOptions): Promise<Agent> {
  const conversation = o.conversation ?? `agent:${o.id}`;
  let run: Run | null = null;
  const turn = (): TurnScope | null => {
    const s = run?.scope();
    return s
      ? {
          agent: o.id,
          conversation,
          turn: s.turn,
          ...(s.stream === undefined ? {} : { stream: s.stream }),
        }
      : null;
  };
  const a = await assemble(o, {
    agent: o.id,
    conversation,
    plugins: o.plugins ?? [],
    turn,
    focus: () => run?.focus() ?? [],
    ...(o.chat ? { chat: o.chat } : {}),
    ...(o.inboxTools === undefined ? {} : { inboxTools: o.inboxTools }),
    ...(o.recall === undefined ? {} : { recall: o.recall }),
    ...(o.trace === undefined ? {} : { trace: o.trace }),
  });
  const words = inboxText(
    o.inboxTools === false ? "" : (o.inboxTools?.prefix ?? ""),
  );
  const base = o.wake?.classify;
  const classify = (item: InboxItem): WakeClass =>
    a.classify(item) ??
    (base ? base(item) : item.waiting > 0 ? "person" : "never");
  const theRun = createRun({
    ...o.run,
    reader: o.id,
    conversation,
    inbox: o.inbox,
    engine: a.engine,
    driver: a.driver,
    source: a.source,
    words,
    ...(o.chat ? { chat: o.chat } : {}),
    ...(o.runStore ? { store: o.runStore } : {}),
    wake: { ...o.wake, classify },
    policies: o.policies ?? [
      ...a.policies,
      answerReminder({ text: words }),
      retryTransient(),
    ],
    ...(o.now ? { now: () => (o.now as () => Date)().getTime() } : {}),
  });
  run = theRun;
  return {
    id: o.id,
    conversation,
    inbox: o.inbox,
    run: theRun,
    engine: a.engine,
    tools: a.tools,
    call: a.call,
    async start() {
      await a.start();
      await theRun.start();
    },
    async close() {
      await theRun.close();
      await a.close();
    },
    on: (l) => theRun.on(l),
  };
}
