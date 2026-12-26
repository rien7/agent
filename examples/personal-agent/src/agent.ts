/**
 * A personal agent you text, on `@rien7/agent-kit`: one chat with its
 * owner, memory, recall, reminders, and a crew of workers for longer jobs.
 * The shape is only this: which streams exist, and which plugins are on.
 *
 *   owner ──texts──▶ chat ──wakes──▶ lead (chat mode)
 *                                     │ task_start
 *                                     ▼
 *                    task stream ◀──▶ worker (one per task)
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
  type Inbox,
  type InboxStore,
} from "@rien7/agent-inbox";
import {
  createAgent,
  crew,
  memory,
  type ReminderStore,
  reminders,
} from "@rien7/agent-kit";
import { oarAdapter } from "@rien7/agent-kit/oar";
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
  inboxStore?: InboxStore;
  memoryStore?: MemoryStore;
  reminderStore?: ReminderStore;
  /** Serve tools over MCP (`serveMcpTools`); absent: only `call` reaches them. */
  serve?: (o: { name: string; tools: HostTool[] }) => Promise<ServedMcpTools>;
  maxWorkers?: number;
}

export interface PersonalAgent {
  inbox: Inbox;
  run: Run;
  crew: Crew;
  engine: ContextEngine;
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
  const inbox = createInbox({ store: o.inboxStore ?? createMemoryStore() });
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

  const team = crew(o.maxWorkers ? { max: o.maxWorkers } : {});
  const agent = await createAgent({
    id,
    conversation: "lead",
    inbox,
    chat: CHAT,
    runtime: oarAdapter({
      runtime: o.runtime,
      installation: o.installation,
      declaration: o.declaration,
      sessionOptions: o.sessionOptions,
      ...(o.serve ? { serve: o.serve } : {}),
    }),
    plugins: [
      memory(o.memoryStore ? { store: o.memoryStore } : {}),
      reminders(o.reminderStore ? { store: o.reminderStore } : {}),
      team,
    ],
  });

  return {
    inbox,
    run: agent.run,
    crew: team.crew(),
    engine: agent.engine,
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
    close: agent.close,
  };
}

const nameOf = (name?: string) => (name ? { name } : {});
