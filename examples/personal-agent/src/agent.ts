/**
 * A personal agent you text, on `@rien7/agent-kit`: one chat with its
 * owner, memory, recall, reminders, and a crew of workers for longer jobs.
 * The shape is only this: which streams exist, and which plugins are on.
 *
 *   owner ──texts──▶ chat ──wakes──▶ lead (chat mode)
 *                                     │ task_start
 *                                     ▼
 *                    task stream ◀──▶ worker (one per task)
 *
 * What it adds over the kit's defaults, each one line or two:
 * - `db`: one SQLite database for everything that outlives the process
 *   (the inbox, runs, contexts, reminders, approvals, the journal).
 * - Approvals: held calls and the runtime's permission requests are asked
 *   in the chat; the owner answers by replying.
 * - `files`: what the agent may send, and where received files are kept.
 * - `screen`: streams where nothing waits on the agent (a group it was
 *   added to) are put to a judge before they cost a turn.
 */

import type {
  AvailableInstallation,
  Runtime,
  SessionCapabilityDeclaration,
  SessionOptions,
} from "@botiverse/oar";
import type { HostTool, ServedMcpTools } from "@botiverse/oar/mcp";
import type { ContextEngine } from "@rien7/agent-context";
import {
  type Attachment,
  createInbox,
  createMemoryStore,
  createSqliteStore,
  type Inbox,
} from "@rien7/agent-inbox";
import type { SqlDatabase } from "@rien7/agent-index";
import type { Judge } from "@rien7/agent-judge";
import {
  askActions,
  createAgent,
  fileCache,
  inboxApprove,
  localFiles,
  memoryKv,
  prefixKv,
  sqliteKv,
} from "@rien7/agent-kit";
import { asks } from "@rien7/agent-kit/asks";
import { crew } from "@rien7/agent-kit/crew";
import { type JournalPlugin, journal } from "@rien7/agent-kit/journal";
import { memory } from "@rien7/agent-kit/memory";
import { oarAdapter } from "@rien7/agent-kit/oar";
import { reminders } from "@rien7/agent-kit/reminders";
import { screen } from "@rien7/agent-kit/screen";
import type { MemoryStore } from "@rien7/agent-memory";
import type { Run } from "@rien7/agent-run";
import type { Crew } from "@rien7/agent-run/crew";
import type { CallOutcome } from "@rien7/agent-tools";

export interface PersonalAgentOptions {
  runtime: Runtime;
  installation: AvailableInstallation;
  declaration: SessionCapabilityDeclaration;
  /** Session options for a conversation (cwd, model…): `lead` or `task:<id>`. */
  sessionOptions(conversation: string): SessionOptions;
  owner: { id: string; name?: string };
  agent?: { id?: string; name?: string };
  /** One database for what outlives the process (`bun:sqlite`, `node:sqlite`); absent: memory. */
  db?: SqlDatabase;
  /** Notes (`createFsStore({ root })`, say); absent: memory. */
  memoryStore?: MemoryStore;
  /** Files the agent may send (under `roots`), and received ones fetched into `cache`. */
  files?: {
    roots: string[];
    cache: string;
    fetch(attachment: Attachment): Promise<Uint8Array | ArrayBuffer | null>;
  };
  /** A judge for streams where nothing waits on the agent; absent: they never wake it. */
  screen?: {
    judge: Judge;
    instructions: string;
    /** How long a stream's activity gathers before it is judged; default 30 s. */
    windowMs?: number;
  };
  /** Serve tools over MCP (`serveMcpTools`); absent: only `call` reaches them. */
  serve?: (o: { name: string; tools: HostTool[] }) => Promise<ServedMcpTools>;
  maxWorkers?: number;
}

export interface PersonalAgent {
  inbox: Inbox;
  run: Run;
  crew: Crew;
  engine: ContextEngine;
  journal: Pick<JournalPlugin, "list" | "get" | "screens">;
  chat: string;
  call(name: string, input: unknown): Promise<CallOutcome>;
  toolNames: string[];
  text(text: string, attachments?: Attachment[]): Promise<void>;
  start(): Promise<void>;
  close(): Promise<void>;
}

const CHAT = "chat";

export async function createPersonalAgent(
  o: PersonalAgentOptions,
): Promise<PersonalAgent> {
  const id = o.agent?.id ?? "agent";
  const store = o.db ? sqliteKv({ db: o.db }) : memoryKv();
  const inbox = createInbox({
    store: o.db ? createSqliteStore({ db: o.db }) : createMemoryStore(),
    // Asks (approvals, `ask_person`) offer their options as buttons where a channel has them.
    actions: askActions,
  });
  if (!(await inbox.stream(CHAT)))
    await inbox.saveStream({
      id: CHAT,
      kind: "chat",
      members: [
        { id: o.owner.id, kind: "person", ...nameOf(o.owner.name) },
        { id, kind: "agent", ...nameOf(o.agent?.name) },
      ],
      bindings: [],
    });

  const approvals = inboxApprove({
    inbox,
    store: prefixKv(store, "approvals/"),
  });
  await approvals.ready;

  const team = crew(o.maxWorkers ? { max: o.maxWorkers } : {});
  const turns = journal();
  const agent = await createAgent({
    id,
    conversation: "lead",
    inbox,
    store,
    approve: approvals.approve,
    chat: CHAT,
    ...(o.files
      ? {
          files: {
            attach: localFiles({ roots: o.files.roots }),
            open: fileCache({ dir: o.files.cache, fetch: o.files.fetch }),
          },
        }
      : {}),
    ...(o.screen?.windowMs === undefined
      ? {}
      : { wake: { screenWindowMs: o.screen.windowMs } }),
    runtime: oarAdapter({
      runtime: o.runtime,
      installation: o.installation,
      declaration: o.declaration,
      sessionOptions: o.sessionOptions,
      ...(o.serve ? { serve: o.serve } : {}),
    }),
    plugins: [
      memory(o.memoryStore ? { store: o.memoryStore } : {}),
      reminders(),
      team,
      asks(),
      turns,
      // Activity in a group nothing there waits on goes to the judge first.
      ...(o.screen
        ? [
            screen({
              judge: o.screen.judge,
              instructions: o.screen.instructions,
              when: (item) => item.kind === "group",
            }),
          ]
        : []),
    ],
  });

  return {
    inbox,
    run: agent.run,
    crew: team.crew(),
    engine: agent.engine,
    journal: turns,
    chat: CHAT,
    call: agent.call,
    toolNames: agent.tools().map((t) => t.tool.name),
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
    start: agent.start,
    async close() {
      await agent.close();
      approvals.close();
    },
  };
}

const nameOf = (name?: string) => (name ? { name } : {});
