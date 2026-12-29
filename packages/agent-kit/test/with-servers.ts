/** An agent in a turn with the servers of `fixtures/mcp-server.ts`, for tests. */
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createInbox,
  createMemoryStore,
  type Inbox,
  type Stream,
} from "@rien7/agent-inbox";
import { type McpPluginOptions, mcpPlugin } from "../src/external.ts";
import {
  type AgentOptions,
  createAgent,
  type McpServerSpec,
  type QuestionAnswer,
  type RuntimeQuestion,
} from "../src/index.ts";
import { scriptedAdapter } from "../src/testing.ts";

const SERVER = join(import.meta.dir, "fixtures", "mcp-server.ts");
const CHAT: Stream = {
  id: "chat",
  kind: "chat",
  members: [
    { id: "p", kind: "person" },
    { id: "a", kind: "agent" },
  ],
  bindings: [],
};

export const until = async (
  cond: () => boolean | Promise<boolean>,
  what: string,
  ms = 4_000,
) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};

/** What a test opened; `closeAll` after each. */
const opened: (() => Promise<unknown> | unknown)[] = [];
export const closing = (f: () => Promise<unknown> | unknown) => {
  opened.push(f);
};
export async function closeAll() {
  for (const close of opened.splice(0).reverse()) await close();
}

/** A server with lists of resources and prompts, that asks people. */
export function server(name = "fx", shelf: unknown = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mcp-"));
  closing(() => rm(dir, { recursive: true, force: true }));
  const SHELF = join(dir, "shelf.json");
  const READS = join(dir, "reads");
  const shelve = (now: unknown) => writeFileSync(SHELF, JSON.stringify(now));
  shelve(shelf);
  writeFileSync(READS, "");
  const spec: McpServerSpec = {
    name,
    command: process.execPath,
    args: [SERVER],
    env: { SHELF, READS, ASKS: "1" },
  };
  return {
    spec,
    /** Have other lists, and say nothing. */
    shelve,
    /** What was read of it, and which prompts were made. */
    reads: () => readFileSync(READS, "utf8").split("\n").filter(Boolean),
  };
}

export async function agentWith(
  servers: McpServerSpec[],
  o: McpPluginOptions = {},
  more: Partial<AgentOptions> = {},
  given?: Inbox,
) {
  const inbox = given ?? createInbox({ store: createMemoryStore() });
  await inbox.saveStream(CHAT);
  const runtime = scriptedAdapter();
  const agent = await createAgent({
    id: "a",
    inbox,
    runtime,
    chat: "chat",
    plugins: [mcpPlugin("m", servers, o)],
    wake: { quietMs: 5, maxWaitMs: 20 },
    run: { noticeMs: 5, tickMs: 0 },
    ...more,
  });
  closing(() => agent.close());
  await agent.start();
  const say = (text: string, data?: Record<string, unknown>) =>
    inbox.append(
      "chat",
      { author: "p", body: { text, ...(data ? { data } : {}) } },
      { basis: null },
    );
  await say("hi");
  await until(() => agent.run.current()?.state === "active", "turn");
  return { agent, inbox, runtime, say };
}

/** A form as a server asks for it. */
export const form = (
  properties: Record<string, unknown>,
  required: string[] = [],
  message = "Fill this in",
) => ({
  message,
  requestedSchema: { type: "object", properties, required },
});

export type { QuestionAnswer, RuntimeQuestion };
