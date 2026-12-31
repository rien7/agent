import { expect, test } from "bun:test";
import { type HostTool, serveMcpTools } from "@botiverse/oar/mcp";
import { scriptedRuntime } from "@botiverse/oar/testing";
import {
  createInbox,
  createMemoryStore,
  type Stream,
} from "@rien7/agent-inbox";
import { type AgentPlugin, createAgent } from "@rien7/agent-kit";
import { defineTool, ok, s, type Tool } from "@rien7/agent-tools";
import {
  asRefused,
  declarationOf,
  mcpBridge,
  oarAdapter,
  oarDefaults,
} from "../src/index.ts";

const until = async (
  cond: () => boolean | Promise<boolean>,
  what: string,
  ms = 2_000,
) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};
const fast = {
  wake: { quietMs: 5, maxWaitMs: 20 },
  run: { noticeMs: 5, tickMs: 0 },
};
const CHAT: Stream = {
  id: "chat",
  kind: "chat",
  members: [
    { id: "p", kind: "person" },
    { id: "a", kind: "agent" },
  ],
  bindings: [],
};
const echo = defineTool({
  name: "echo",
  description: "Echo.",
  input: s.object({ text: s.string() }),
  effect: "read",
  run: ({ text }) => ok(`echo:${text}`),
}) as Tool<unknown>;
const withEcho: AgentPlugin = {
  name: "p",
  setup: () => ({ tools: [{ tools: [echo], scope: () => ({}) }] }),
};
const CREDENTIALS = "the runtime keeps them in plain text";

/** A scripted runtime that refuses entries with credentials, as oar does for one that declares it. */
const refusing = (seen: Record<string, unknown>[]) => {
  const scripted = scriptedRuntime({
    turn: async (t) => {
      seen.push(t.options as unknown as Record<string, unknown>);
      t.say("ok");
    },
  });
  return {
    ...scripted,
    refusedSessionOptions: { mcpServerCredentials: CREDENTIALS },
    sessionCapabilities: () => ({ mcpTransports: ["stdio", "http"] as const }),
    session: async (...of: Parameters<typeof scripted.session>) => {
      const credentialed = (of[1].mcpServers ?? []).filter(
        (m) =>
          ("headers" in m && Object.keys(m.headers ?? {}).length > 0) ||
          ("env" in m && Object.keys(m.env ?? {}).length > 0),
      );
      if (credentialed.length)
        throw Object.assign(new Error(`mcpServers: ${CREDENTIALS}`), {
          name: "UnsupportedOptionError",
          option: "mcpServers",
        });
      return scripted.session(...of);
    },
  };
};

const served = (calls: HostTool[][]) => async (o: { tools: HostTool[] }) => {
  calls.push(o.tools);
  return {
    server: {
      name: "agent",
      type: "http" as const,
      origin: "serveMcpTools" as const,
      url: "http://127.0.0.1:9/mcp",
      headers: { Authorization: "Bearer sekret" },
    },
    setTools: () => undefined,
    close: async () => undefined,
  };
};

test("declarationOf: the runtime's static refusals go under what it declares, or under what is given", () => {
  const runtime = {
    refusedSessionOptions: { approvals: "static", env: "static" },
    manualCompaction: { kind: "unsupported", reason: "r" } as const,
    sessionCapabilities: () => ({
      steer: true,
      refusedSessionOptions: { env: "installed" },
    }),
  };
  const installation = { kind: "available" } as never;
  expect(declarationOf(runtime as never, installation)).toEqual({
    steer: true,
    refusedSessionOptions: { approvals: "static", env: "installed" },
    manualCompaction: { kind: "unsupported", reason: "r" },
  });
  expect(
    declarationOf(runtime as never, installation, { images: true }),
  ).toEqual({
    images: true,
    refusedSessionOptions: { approvals: "static", env: "static" },
    manualCompaction: { kind: "unsupported", reason: "r" },
  });
  expect(declarationOf({} as never, installation)).toEqual({});
});

test("a runtime that refuses MCP credentials, with no bridge: the agent does not start, and says why", async () => {
  const runtime = refusing([]);
  const inbox = createInbox({ store: createMemoryStore() });
  await inbox.saveStream(CHAT);
  const calls: HostTool[][] = [];
  const started = createAgent({
    id: "a",
    inbox,
    runtime: oarAdapter({
      runtime,
      installation: (await runtime.installation?.()) as never,
      sessionOptions: () => ({ cwd: process.cwd() }),
      serve: served(calls),
    }),
    chat: "chat",
    ...fast,
    plugins: [withEcho],
  });
  await expect(started).rejects.toMatchObject({
    message: expect.stringContaining(CREDENTIALS),
    failure: "refused",
  });
  // Nothing was served for a runtime that could not have it.
  expect(calls).toEqual([]);
});

test("a runtime that refuses MCP credentials, with a bridge: a stdio entry without env, the credential in the session's environment", async () => {
  const seen: Record<string, unknown>[] = [];
  const runtime = refusing(seen);
  const inbox = createInbox({ store: createMemoryStore() });
  await inbox.saveStream(CHAT);
  const agent = await createAgent({
    id: "a",
    inbox,
    runtime: oarAdapter({
      runtime,
      installation: (await runtime.installation?.()) as never,
      sessionOptions: () => ({ cwd: process.cwd(), env: { BASE: "1" } }),
      serve: served([]),
      bridge: { command: "/bin/host", args: ["mcp-bridge"] },
    }),
    chat: "chat",
    ...fast,
    plugins: [withEcho],
  });
  await agent.start();
  await inbox.append(
    "chat",
    { author: "p", body: { text: "hi" } },
    { basis: null },
  );
  await until(() => seen.length >= 1, "a turn");
  expect(seen[0]?.mcpServers).toEqual([
    {
      name: "agent",
      command: "/bin/host",
      args: ["mcp-bridge", "http://127.0.0.1:9/mcp"],
    },
  ]);
  expect(seen[0]?.env).toEqual({
    BASE: "1",
    [oarDefaults.adapter.bridgeEnv]: "Bearer sekret",
  });
  await agent.close();
});

test("a runtime that takes credentials: the served entry as it is, nothing in the environment", async () => {
  const seen: Record<string, unknown>[] = [];
  const scripted = scriptedRuntime({
    turn: async (t) => {
      seen.push(t.options as unknown as Record<string, unknown>);
      t.say("ok");
    },
  });
  const inbox = createInbox({ store: createMemoryStore() });
  await inbox.saveStream(CHAT);
  const agent = await createAgent({
    id: "a",
    inbox,
    runtime: oarAdapter({
      runtime: scripted,
      installation: (await scripted.installation?.()) as never,
      sessionOptions: () => ({ cwd: process.cwd() }),
      serve: served([]),
      bridge: { command: "/bin/host" },
    }),
    chat: "chat",
    ...fast,
    plugins: [withEcho],
  });
  await agent.start();
  await inbox.append(
    "chat",
    { author: "p", body: { text: "hi" } },
    { basis: null },
  );
  await until(() => seen.length >= 1, "a turn");
  expect(seen[0]?.mcpServers).toEqual([
    expect.objectContaining({
      type: "http",
      headers: { Authorization: "Bearer sekret" },
    }),
  ]);
  expect(seen[0]?.env).toBeUndefined();
  await agent.close();
});

test("asRefused: an option the runtime refused is a refused failure; listing a working directory that failed is not", () => {
  const refused = Object.assign(new Error("no"), {
    name: "UnsupportedOptionError",
    option: "mcpServers",
  });
  expect(asRefused(refused)).toMatchObject({ failure: "refused" });
  const listing = Object.assign(new Error("later"), {
    name: "UnsupportedOptionError",
    option: "cwd",
    reason: "listing_unavailable",
  });
  expect((asRefused(listing) as { failure?: string }).failure).toBeUndefined();
  const other = new Error("boom");
  expect((asRefused(other) as { failure?: string }).failure).toBeUndefined();
});

/** Lines the runtime writes, one at a time, after `gate` for each. */
async function* written(lines: readonly unknown[], gate: () => Promise<void>) {
  for (const l of lines) {
    await gate();
    yield `${typeof l === "string" ? l : JSON.stringify(l)}\n`;
  }
}

test("mcpBridge: a stdio client lists and calls served tools through it, with the credential it was given", async () => {
  const s = await serveMcpTools({
    name: "agent",
    tools: [
      {
        name: "echo",
        description: "Echo.",
        inputSchema: { type: "object", properties: { text: {} } },
        handler: async (input) => `echo:${String(input.text)}`,
      },
    ],
  });
  try {
    const { url, headers } = s.server as {
      url: string;
      headers: Record<string, string>;
    };
    const out: unknown[] = [];
    await mcpBridge({
      url,
      ...(headers.Authorization
        ? { authorization: headers.Authorization }
        : {}),
      input: written(
        [
          {
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "t", version: "1" },
            },
          },
          { jsonrpc: "2.0", method: "notifications/initialized" },
          { jsonrpc: "2.0", id: 2, method: "tools/list" },
          "not json",
          {
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: { name: "echo", arguments: { text: "hi" } },
          },
        ],
        // Each after the one before is answered: replies come in order.
        () => until(() => true, "gate"),
      ),
      write: (line) => {
        out.push(JSON.parse(line));
      },
    });
    const byId = (id: unknown) =>
      out.find((m) => (m as { id?: unknown }).id === id) as
        | { result?: { tools?: { name: string }[]; content?: unknown } }
        | undefined;
    expect(byId(1)?.result).toBeDefined();
    expect(byId(2)?.result?.tools?.map((t) => t.name)).toEqual(["echo"]);
    expect(byId(3)?.result).toEqual({
      content: [{ type: "text", text: "echo:hi" }],
    });
    expect(byId(null)).toMatchObject({ error: { code: -32700 } });
  } finally {
    await s.close();
  }
});

test("mcpBridge: without the credential, a request fails as a JSON-RPC error; it goes nowhere but a loopback URL", async () => {
  const s = await serveMcpTools({ name: "agent", tools: [] });
  try {
    const { url } = s.server as { url: string };
    const out: unknown[] = [];
    await mcpBridge({
      url,
      input: written(
        [{ jsonrpc: "2.0", id: 1, method: "tools/list" }],
        async () => {},
      ),
      write: (line) => {
        out.push(JSON.parse(line));
      },
    });
    expect(out).toEqual([
      {
        jsonrpc: "2.0",
        id: 1,
        error: { code: -32603, message: expect.stringContaining("401") },
      },
    ]);
  } finally {
    await s.close();
  }
  await expect(
    mcpBridge({
      url: "http://example.com/mcp",
      authorization: "Bearer x",
      input: written([], async () => {}),
      write: () => undefined,
    }),
  ).rejects.toThrow("loopback");
});
