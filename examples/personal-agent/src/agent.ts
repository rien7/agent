/**
 * A personal agent you text: one chat with its owner, memory, recall over
 * what was said, reminders, and workers for longer jobs. Everything here is
 * glue over the packages; nothing in it is a mechanism of its own.
 *
 *   owner ──texts──▶ chat stream ──wakes──▶ lead run (chat mode)
 *                                              │ task_start
 *                                              ▼
 *                         task stream ◀──▶ worker run (one per task)
 *
 * The runtime is any oar runtime. Tools reach it over MCP when `serve` is
 * given (`serveMcpTools` from `@botiverse/oar/mcp`); tests call them directly.
 */

import type {
  AvailableInstallation,
  Runtime,
  SessionCapabilityDeclaration,
  SessionOptions,
} from "@botiverse/oar";
import type { HostTool, ServedMcpTools } from "@botiverse/oar/mcp";
import {
  type ContextEngine,
  type ContextStore,
  type ContextTool,
  contextTools,
  createContext,
  memoryContextStore,
  resolverRegistry,
} from "@rien7/agent-context";
import { oarHost } from "@rien7/agent-context/oar";
import {
  conversationResolver,
  traceSource,
} from "@rien7/agent-context/sources";
import {
  type Attachment,
  createInbox,
  createMemoryStore as createMemoryInboxStore,
  type Inbox,
  type InboxStore,
  type InboxTool,
  inboxArchive,
  inboxSource,
  inboxTools,
} from "@rien7/agent-inbox";
import { createMemoryIndex } from "@rien7/agent-index";
import {
  createMemoryStore,
  type MemoryStore,
  type MemoryTool,
  memoryResolver,
  memorySource,
  memoryTools,
  openMemory,
} from "@rien7/agent-memory";
import { createRun, type Run } from "@rien7/agent-run";
import {
  type Crew,
  createCrew,
  taskAwaits,
  taskClassify,
} from "@rien7/agent-run/crew";
import { oarDriver } from "@rien7/agent-run/oar";
import {
  type CallOutcome,
  defineTool,
  invoke,
  ok,
  s,
  type Tool,
} from "@rien7/agent-tools";
import { toHostTools } from "@rien7/agent-tools/oar";

export interface PersonalAgentOptions {
  runtime: Runtime;
  installation: AvailableInstallation;
  declaration: SessionCapabilityDeclaration;
  /** Session options for a conversation (cwd, model…): `lead` or `task:<id>`. MCP servers are added. */
  sessionOptions(conversation: string): SessionOptions;
  owner: { id: string; name?: string };
  agent?: { id?: string; name?: string };
  inboxStore?: InboxStore;
  memoryStore?: MemoryStore;
  contextStore?: ContextStore;
  /** Serve tools over MCP; absent: the tools are only returned. */
  serve?: (o: { name: string; tools: HostTool[] }) => Promise<ServedMcpTools>;
  maxWorkers?: number;
  now?: () => Date;
}

export interface PersonalAgent {
  inbox: Inbox;
  run: Run;
  crew: Crew;
  engine: ContextEngine;
  /** Call one of the lead's tools as the lead's current turn (for tests, or another binding). */
  call(name: string, input: unknown): Promise<CallOutcome>;
  /** The lead's tool names. */
  toolNames: string[];
  /** The chat stream id. */
  chat: string;
  /** The owner texts the agent. */
  text(text: string, attachments?: Attachment[]): Promise<void>;
  start(): Promise<void>;
  close(): Promise<void>;
}

const CHAT = "chat";
const LEAD = "lead";

export async function createPersonalAgent(
  o: PersonalAgentOptions,
): Promise<PersonalAgent> {
  const agentId = o.agent?.id ?? "agent";
  const now = o.now ?? (() => new Date());
  const clock = { id: "clock", kind: "system" as const, name: "reminder" };

  // The record: one chat, task streams beside it.
  const inbox = createInbox({
    store: o.inboxStore ?? createMemoryInboxStore(),
    awaits: taskAwaits(),
  });
  if (!(await inbox.stream(CHAT)))
    await inbox.saveStream({
      id: CHAT,
      kind: "chat",
      members: [
        { id: o.owner.id, kind: "person", ...nameOf(o.owner.name) },
        { id: agentId, kind: "agent", ...nameOf(o.agent?.name) },
        clock,
      ],
      bindings: [],
    });

  // Memory and recall.
  const memory = openMemory({ store: o.memoryStore ?? createMemoryStore() });
  const archive = inboxArchive(inbox, {
    reader: agentId,
    streams: async () => (await inbox.streams(agentId)).map((st) => st.id),
  });
  const registry = resolverRegistry([
    memoryResolver(memory),
    conversationResolver({ archive, kinds: ["inbox:entry"] }),
  ]);

  // Workers: one context engine and one oar host for all of them.
  const served = new Map<string, ServedMcpTools>();
  const mcp = (conversation: string) => {
    const s = served.get(conversation);
    return s ? [s.server] : [];
  };
  const options = (conversation: string): SessionOptions => {
    const base = o.sessionOptions(conversation);
    const servers = mcp(conversation);
    return servers.length
      ? { ...base, mcpServers: [...(base.mcpServers ?? []), ...servers] }
      : base;
  };
  const workerHost = oarHost({
    runtime: o.runtime,
    installation: o.installation,
    declaration: o.declaration,
    options,
  });
  const crew: Crew = createCrew({
    inbox,
    lead: agentId,
    ...(o.maxWorkers ? { max: o.maxWorkers } : {}),
    spawn: async ({ conversation, scope }) => {
      if (o.serve)
        served.set(
          conversation,
          await o.serve({
            name: "task",
            tools: toHostTools(crew.workerTools(), {
              scope: () => scope(),
            }),
          }),
        );
      return {
        engine: workerEngine,
        driver: oarDriver({
          engine: workerEngine,
          live: workerHost.live,
          conversation,
        }),
        close: async () => {
          const session = await workerEngine.session(conversation);
          if (session) await workerHost.close(session).catch(() => undefined);
          await served.get(conversation)?.close();
          served.delete(conversation);
        },
      };
    },
  });
  // Started only once the crew starts, so `spawn` above can use it.
  const workerEngine = createContext({
    host: workerHost,
    store: memoryContextStore(),
    sources: [crew.workerSource()],
  });
  const theCrew = crew;

  // The lead.
  const host = oarHost({
    runtime: o.runtime,
    installation: o.installation,
    declaration: o.declaration,
    options,
  });
  let run: Run | null = null;
  const inboxCtx = inboxSource({
    inbox,
    reader: () => agentId,
    focus: () => run?.focus() ?? [],
    inline: () => [CHAT],
  });
  const engine: ContextEngine = createContext({
    host,
    store: o.contextStore ?? memoryContextStore(),
    owns: { memory: true, schedule: true },
    sources: [
      memorySource(memory),
      inboxCtx,
      theCrew.leadSource(),
      traceSource({ read: (c) => engine.trace(c) }),
    ],
  });
  run = createRun({
    reader: agentId,
    conversation: LEAD,
    inbox,
    engine,
    driver: oarDriver({ engine, live: host.live, conversation: LEAD }),
    source: inboxCtx,
    chat: CHAT,
    wake: { classify: taskClassify() },
  });
  const lead = run;

  // Reminders: a timer writes into the chat as the clock, which wakes the agent.
  const timers = new Set<ReturnType<typeof setTimeout>>();
  const remind = defineTool({
    name: "remind",
    description:
      "Set a reminder: at that time its text arrives in the chat as a message from the reminder clock, and you decide what to do with it.",
    input: s.object({
      at: s.string().describe("When, as an ISO time with its offset."),
      text: s.string({ min: 1 }),
    }),
    effect: "write",
    run: (input) => {
      const ms = Date.parse(input.at) - now().getTime();
      if (Number.isNaN(ms))
        return ok({ set: false }, "not a time: use an ISO time");
      const t = setTimeout(
        () => {
          timers.delete(t);
          void inbox.append(
            CHAT,
            { author: clock.id, body: { text: input.text } },
            { basis: null },
          );
        },
        Math.max(0, ms),
      );
      timers.add(t);
      return ok({ set: true, at: input.at }, `Set for ${input.at}.`);
    },
  });

  // The lead's tools, each set with its own scope.
  const inboxSet: InboxTool[] = inboxTools(inbox);
  const memorySet: MemoryTool[] = memoryTools(memory);
  const recallSet: ContextTool[] = contextTools({
    registry,
    recall: { index: createMemoryIndex(), archive },
  });
  const turnScope = () => lead.scope();
  const memoryScope = () => {
    const sc = lead.scope();
    return sc
      ? {
          attribution: {
            kind: "turn" as const,
            id: sc.turn,
            author: "agent" as const,
            at: now().toISOString(),
          },
        }
      : null;
  };
  const recallScope = () => (lead.scope() ? { conversation: LEAD } : null);
  const bound = new Map<string, (input: unknown) => Promise<CallOutcome>>();
  const bind = <S>(set: readonly Tool<S>[], scope: () => S | null) => {
    for (const t of set)
      bound.set(t.name, (input) => {
        const sc = scope();
        if (sc === null) throw new Error("no turn is running");
        return invoke(t, input, { scope: sc });
      });
  };
  bind(inboxSet, turnScope);
  bind(theCrew.leadTools(), turnScope);
  bind(memorySet, memoryScope);
  bind(recallSet, recallScope);
  bind([remind], turnScope);
  if (o.serve)
    served.set(
      LEAD,
      await o.serve({
        name: "agent",
        tools: [
          ...toHostTools([...inboxSet, ...theCrew.leadTools()], {
            scope: turnScope,
          }),
          ...toHostTools(memorySet, { scope: memoryScope }),
          ...toHostTools(recallSet, { scope: recallScope }),
          ...toHostTools([remind], { scope: turnScope }),
        ],
      }),
    );

  return {
    inbox,
    run: lead,
    crew: theCrew,
    engine,
    call: (name, input) => {
      const f = bound.get(name);
      if (!f) throw new Error(`no tool ${name}`);
      return f(input);
    },
    toolNames: [...bound.keys()],
    chat: CHAT,
    async text(text, attachments) {
      await inbox.append(
        CHAT,
        {
          author: o.owner.id,
          body: { text, ...(attachments?.length ? { attachments } : {}) },
        },
        { basis: null },
      );
    },
    async start() {
      await theCrew.start();
      await lead.start();
    },
    async close() {
      for (const t of timers) clearTimeout(t);
      await lead.close();
      await theCrew.close();
      const session = await engine.session(LEAD);
      if (session) await host.close(session).catch(() => undefined);
      for (const s of served.values()) await s.close();
      served.clear();
    },
  };
}

const nameOf = (name?: string) => (name ? { name } : {});
