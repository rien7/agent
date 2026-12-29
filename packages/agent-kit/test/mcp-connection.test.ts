import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createInbox,
  createMemoryStore,
  type Stream,
} from "@rien7/agent-inbox";
import {
  type CallOutcome,
  defineTool,
  invoke,
  ok,
  s,
} from "@rien7/agent-tools";
import {
  connectMcp,
  type McpEvent,
  type McpPluginOptions,
  type McpTools,
  type McpToolsOptions,
  mcpPlugin,
  mcpPool,
} from "../src/external.ts";
import {
  type Agent,
  type AgentOptions,
  type Approve,
  createAgent,
  type McpServerSpec,
  memoryKv,
} from "../src/index.ts";
import { launchHash } from "../src/mcp-connection.ts";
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
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const until = async (
  cond: () => boolean | Promise<boolean>,
  what: string,
  ms = 4_000,
) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await pause(5);
  }
};

/** What a test opened, closed whatever became of it. */
const opened: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  for (const close of opened.splice(0).reverse()) await close();
});

/** A stdio server the test can watch and steer. */
function fixture(name = "fx", env: Record<string, string> = {}) {
  const dir = mkdtempSync(join(tmpdir(), "mcp-"));
  const LOG = join(dir, "log");
  const GATE = join(dir, "gate");
  const EXTRAS = join(dir, "extras.json");
  const spec: McpServerSpec = {
    name,
    command: process.execPath,
    args: [SERVER],
    env: { LOG, GATE, EXTRAS, ...env },
  };
  return {
    spec,
    starts: () =>
      existsSync(LOG) ? readFileSync(LOG, "utf8").split("\n").length - 1 : 0,
    fail: () => writeFile(GATE, ""),
    mend: () => rm(GATE),
    extras: (tools: unknown[]) => writeFile(EXTRAS, JSON.stringify(tools)),
  };
}

async function connect(spec: McpServerSpec, o: McpToolsOptions = {}) {
  const events: McpEvent[] = [];
  const mcp = await connectMcp(spec, {
    ...o,
    onEvent: (e) => {
      events.push(e);
      o.onEvent?.(e);
    },
  });
  opened.push(() => mcp.close());
  return {
    mcp,
    call: (name: string, input: unknown = {}) => callOf(mcp, name, input),
    kinds: () => events.map((e) => e.kind).filter((k) => k !== "stderr"),
  };
}
function callOf(mcp: McpTools, name: string, input: unknown = {}) {
  const tool = mcp.tools.find((t) => t.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return invoke(tool, input, { scope: { agent: "a", turn: "t" } as never });
}

/** An agent in a turn, with servers. */
async function agentWith(
  servers: McpServerSpec[],
  o: McpPluginOptions = {},
  more: Partial<AgentOptions> = {},
) {
  const inbox = createInbox({ store: createMemoryStore() });
  await inbox.saveStream(CHAT);
  const agent = await createAgent({
    id: "a",
    inbox,
    runtime: scriptedAdapter(),
    chat: "chat",
    plugins: [mcpPlugin("m", servers, o)],
    wake: { quietMs: 5, maxWaitMs: 20 },
    run: { noticeMs: 5, tickMs: 0 },
    ...more,
  });
  opened.push(() => agent.close());
  await agent.start();
  await inbox.append(
    "chat",
    { author: "p", body: { text: "hi" } },
    { basis: null },
  );
  await until(() => agent.run.current()?.state === "active", "turn");
  return agent;
}
const part = (agent: Agent, server = "fx") =>
  agent.plugins()[0]?.parts.find((p) => p.id === `server:${server}`);
const names = (agent: Agent) => agent.tools().map((t) => t.tool.name);
const errorOf = (o: CallOutcome) => (o.result.ok ? null : o.result.error);

describe("a server's tool list is kept", () => {
  test("the first run connects and keeps it; the next one connects at the first call", async () => {
    const f = fixture("fx", { GREETING: "a-secret-value " });
    const cache = memoryKv();
    const first = await agentWith([f.spec], { cache });
    expect(part(first)).toMatchObject({ state: "ready", tools: 5 });
    expect(f.starts()).toBe(1);
    // One entry, of the tools alone.
    expect(cache.data.size).toBe(1);
    const [key, value] = [...cache.data][0] ?? ["", ""];
    expect(key).toMatch(/^[0-9a-f]{64}$/);
    expect(value).toContain("Removes everything.");
    expect(value).not.toContain("a-secret-value");

    const next = await agentWith([f.spec], { cache });
    expect(part(next)).toMatchObject({ state: "idle", tools: 5 });
    expect(names(next)).toContain("fx-echo");
    expect(f.starts()).toBe(1);
    const [one, two] = await Promise.all([
      next.call("fx-echo", { text: "x" }),
      next.call("fx-echo", { text: "y" }),
    ]);
    expect([one?.text, two?.text]).toEqual([
      "a-secret-value x",
      "a-secret-value y",
    ]);
    expect(f.starts()).toBe(2);
    expect(part(next)).toMatchObject({ state: "ready" });
  });

  test("by default in the plugin's own storage; another launch of the server is another entry", async () => {
    const f = fixture();
    const stores = new Map<string, ReturnType<typeof memoryKv>>();
    const kv = (ns: string) => {
      const had = stores.get(ns) ?? memoryKv();
      stores.set(ns, had);
      return had;
    };
    await agentWith([f.spec], {}, { kv });
    expect(stores.get("a/m/mcp")?.data.size).toBe(1);
    expect(part(await agentWith([f.spec], {}, { kv }))?.state).toBe("idle");
    const { mcp } = await connect(f.spec, {
      cache: kv("a/m/mcp"),
      cwd: tmpdir(),
    });
    expect(mcp.tools.length).toBe(5);
    expect(stores.get("a/m/mcp")?.data.size).toBe(2);
    expect(f.starts()).toBe(2);
  });

  test("what is kept is no good, or the store fails: it connects", async () => {
    const f = fixture();
    const bad = {
      ...memoryKv(),
      get: async () => ({ v: 1, tools: [{ name: 7 }] }),
      put: async () => {
        throw new Error("read-only");
      },
    };
    expect((await connect(f.spec, { cache: bad })).kinds()).toEqual([
      "connected",
    ]);
  });

  test("a tool that does more than was kept of it is not run on the old terms", async () => {
    const f = fixture();
    const cache = memoryKv();
    await f.extras([{ name: "peek", annotations: { readOnlyHint: true } }]);
    await connect(f.spec, { cache });
    await f.extras([{ name: "peek", annotations: { destructiveHint: true } }]);
    const { mcp, call, kinds } = await connect(f.spec, { cache });
    expect(mcp.tools.find((t) => t.name === "peek")?.effect).toBe("read");
    expect(errorOf(await call("peek"))).toMatchObject({
      code: "unavailable",
      retry: "later",
      details: { delivery: "not_sent" },
    });
    expect(kinds()).toEqual(["tools_changed", "connected"]);
    expect(mcp.tools.find((t) => t.name === "peek")?.effect).toBe(
      "destructive",
    );
    expect((await call("peek")).text).toBe("ran peek");
  });
});

describe("a server that cannot be reached", () => {
  test("calls fail at once until it is tried again; the host can have it tried sooner", async () => {
    const f = fixture();
    const cache = memoryKv();
    await connect(f.spec, { cache });
    await f.fail();
    const agent = await agentWith([f.spec], { cache });
    const failed = errorOf(await agent.call("fx-echo", { text: "x" }));
    expect(failed).toMatchObject({
      code: "unavailable",
      retry: "later",
      details: { delivery: "not_sent", retryAt: expect.any(String) },
    });
    expect(f.starts()).toBe(2);
    const p = part(agent);
    expect(p).toMatchObject({
      state: "failed",
      reason: "connect_failed",
      tools: 5,
      reconnectable: true,
    });
    expect((p?.retryAt ?? 0) - Date.now()).toBeGreaterThan(50_000);
    // Its tools are still there: a call says why, without a try.
    const again = errorOf(await agent.call("fx-echo", { text: "x" }));
    expect(again?.message).toContain("cannot be reached");
    expect(again?.message).toContain(
      new Date(p?.retryAt ?? 0).toISOString().slice(0, 16),
    );
    expect(f.starts()).toBe(2);

    const ref = { plugin: "m", id: "server:fx" };
    expect(await agent.reconnect(ref)).toBe("failed");
    expect(f.starts()).toBe(3);
    await f.mend();
    expect(errorOf(await agent.call("fx-echo", { text: "x" }))?.code).toBe(
      "unavailable",
    );
    expect(await agent.reconnect(ref)).toBe("ready");
    expect(part(agent)).toMatchObject({ state: "ready", tools: 5 });
    expect((await agent.call("fx-echo", { text: "x" })).text).toBe("x");
    // One that is connected is left as it is.
    expect(await agent.reconnect(ref)).toBe("ready");
    expect(f.starts()).toBe(4);
    expect(await agent.reconnect({ ...ref, id: "server:none" })).toBe(
      "not_found",
    );
  });

  test("the host reaches a worker's through the agent that spawned it", async () => {
    const f = fixture();
    await f.fail();
    let worker: Agent | undefined;
    const lead = await agentWith([], undefined, {
      plugins: [
        {
          name: "boss",
          async setup(ctx) {
            worker = await ctx.spawn({
              id: "w",
              plugins: [mcpPlugin("m", [f.spec])],
            });
            return {};
          },
        },
      ],
    });
    opened.push(() => worker?.close());
    const ref = { plugin: "m", id: "server:fx" };
    expect(await lead.reconnect(ref)).toBe("not_found");
    expect(await lead.reconnect(ref, { agent: "w" })).toBe("failed");
    await f.mend();
    expect(await lead.reconnect(ref, { agent: "w" })).toBe("ready");
    expect(part(worker as Agent)).toMatchObject({ state: "ready", tools: 5 });
  });

  test("it is tried again once the time is over", async () => {
    let now = 1_000_000;
    const f = fixture();
    const cache = memoryKv();
    await connect(f.spec, { cache });
    await f.fail();
    const { call } = await connect(f.spec, { cache, now: () => now });
    await call("echo", { text: "x" });
    now += 59_999;
    await call("echo", { text: "x" });
    expect(f.starts()).toBe(2);
    await f.mend();
    now += 1;
    expect((await call("echo", { text: "x" })).text).toBe("x");
  });

  test("a call does not wait longer for the connection than for its answer: it was not sent", async () => {
    // Takes what it is told, and says nothing; its end is written down.
    const over = join(mkdtempSync(join(tmpdir(), "mcp-")), "over");
    const spec = {
      name: "mute",
      command: "sh",
      args: ["-c", `cat > /dev/null; echo > "$0"`, over],
    };
    const cache = memoryKv();
    await cache.put(launchHash({ spec }), {
      v: 1,
      tools: [{ name: "do", inputSchema: { type: "object" } }],
    });
    const { mcp, call } = await connect(spec, { cache, timeoutMs: 50 });
    expect(errorOf(await call("do"))).toMatchObject({
      code: "timeout",
      retry: "later",
      details: { delivery: "not_sent" },
    });
    // Still connecting: closing ends that too.
    expect(existsSync(over)).toBe(false);
    await mcp.close();
    await until(() => existsSync(over), "its end");
  });

  test("one that never started has no tools; reconnected to, it brings them", async () => {
    const f = fixture("fx", { INSTRUCTIONS: "HOW TO" });
    await f.fail();
    const agent = await agentWith([f.spec]);
    expect(part(agent)).toMatchObject({
      state: "failed",
      reason: "connect_failed",
    });
    expect(names(agent)).not.toContain("fx-echo");
    await f.mend();
    const ref = { plugin: "m", id: "server:fx" };
    expect(await agent.reconnect(ref)).toBe("ready");
    await until(() => names(agent).includes("fx-echo"), "its tools");
    expect(part(agent)).toMatchObject({ state: "ready", tools: 5 });
    expect((await agent.call("fx-echo", { text: "x" })).text).toBe("x");
  });
});

describe("a server nothing calls", () => {
  test("is closed after a while, and started again by the next call", async () => {
    let now = 0;
    const f = fixture();
    const { call, kinds } = await connect(f.spec, {
      idleMs: 10,
      now: () => now,
    });
    await call("echo", { text: "x" });
    // The clock stands still: however often it looks, no time has passed.
    await pause(60);
    expect(kinds()).toEqual(["connected"]);
    now = 10;
    await until(() => kinds().includes("idle"), "idle");
    expect((await call("echo", { text: "y" })).text).toBe("y");
    expect(kinds()).toEqual(["connected", "idle", "reconnected"]);
    expect(f.starts()).toBe(2);
  });

  test("is not closed under a call that waits for a person, nor one that runs", async () => {
    const f = fixture();
    let answer: (a: "allow") => void = () => {};
    let asked = false;
    const approve: Approve = () => {
      asked = true;
      return new Promise((r) => {
        answer = r;
      });
    };
    let now = Date.now();
    const plugin = mcpPlugin("m", [f.spec], {
      idleMs: 20,
      policy: { allServers: { ask: "writes" } },
    });
    // The clock is the test's for the servers alone.
    const agent = await agentWith([], undefined, {
      approve,
      plugins: [
        {
          name: "m",
          setup: (ctx) => plugin.setup({ ...ctx, now: () => new Date(now) }),
        },
      ],
    });
    const held = agent.call("fx-drop_all", {});
    await until(() => asked, "asked");
    now += 60_000;
    await pause(100);
    expect(part(agent)?.state).toBe("ready");
    answer("allow");
    expect((await held).text).toBe("dropped");
    expect(f.starts()).toBe(1);
    now += 60_000;
    await until(() => part(agent)?.state === "idle", "idle after it");
    expect(part(agent)).toMatchObject({ state: "idle", tools: 5 });

    const running = await connect(f.spec, { idleMs: 20, timeoutMs: 200 });
    await f.extras([{ name: "hang" }]);
    await until(async () => {
      await running.call("retool", { tools: [{ name: "hang" }] });
      return running.mcp.tools.some((t) => t.name === "hang");
    }, "hang");
    const before = running.kinds().filter((k) => k === "idle").length;
    await running.call("hang");
    expect(running.kinds().filter((k) => k === "idle").length).toBe(before);
  });
});

describe("a server whose tools change", () => {
  const read = { annotations: { readOnlyHint: true, openWorldHint: false } };

  test("new ones are taken, those gone are gone; the policy's filter and what is kept follow", async () => {
    const f = fixture();
    const cache = memoryKv();
    const own = await agentWith([f.spec], {
      cache,
      policy: { allServers: { tools: { deny: ["hidden"] } } },
    });
    const change = (tools: unknown[]) =>
      own.call("fx-retool", { tools }) as Promise<CallOutcome>;
    await change([{ name: "look", ...read }, { name: "hidden" }]);
    await until(() => names(own).includes("fx-look"), "look");
    expect(names(own)).not.toContain("fx-hidden");
    expect(part(own)).toMatchObject({ state: "ready", tools: 6 });
    expect((await own.call("fx-look", {})).text).toBe("ran look");
    expect([...cache.data.values()].join()).toContain('"look"');
    await change([{ name: "note" }]);
    await until(() => names(own).includes("fx-note"), "note");
    expect(names(own)).not.toContain("fx-look");
    expect(part(own)).toMatchObject({ tools: 6 });
    expect([...cache.data.values()].join()).not.toContain('"look"');
    await expect(own.call("fx-look", {})).rejects.toThrow("no tool");
  });

  test("a new write is held where the policy asks for writes", async () => {
    const f = fixture();
    let asks = 0;
    const agent = await agentWith(
      [f.spec],
      { policy: { allServers: { ask: "writes" } } },
      {
        approve: async () => {
          asks++;
          return "allow";
        },
      },
    );
    await agent.call("fx-retool", { tools: [{ name: "note" }] });
    await until(() => names(agent).includes("fx-note"), "note");
    expect(asks).toBe(1);
    expect((await agent.call("fx-note", {})).text).toBe("ran note");
    expect(asks).toBe(2);
  });

  test("a new name that is taken is left out, and the part says so", async () => {
    // `x` of server `a-b`, and `b-x` of server `a`: one name.
    const a = fixture("a");
    const ab = fixture("a-b");
    await ab.extras([{ name: "x" }]);
    const mine = defineTool({
      name: "a-own",
      description: "The host's.",
      input: s.object({}),
      effect: "read",
      run: () => ok("mine"),
    });
    const agent = await agentWith([a.spec, ab.spec], {}, { tools: [mine] });
    expect(names(agent)).toContain("a-b-x");
    await agent.call("a-retool", { tools: [{ name: "b-x" }, { name: "y" }] });
    await until(() => names(agent).includes("a-y"), "y");
    expect(part(agent, "a")).toMatchObject({
      state: "ready",
      tools: 6,
      reason: "name_clash",
      message: expect.stringContaining("a-b-x"),
    });
    expect((await agent.call("a-b-x", {})).text).toBe("ran x");
    // Taken by a tool that is not a server's.
    await agent.call("a-retool", { tools: [{ name: "own" }] });
    await until(
      () => part(agent, "a")?.message?.includes("a-own") === true,
      "own",
    );
    await until(() => !names(agent).includes("a-y"), "y is gone");
    expect((await agent.call("a-own", {})).text).toBe("mine");
    // Free again: the other server's goes, and this one's is taken.
    await agent.call("a-b-retool", { tools: [] });
    await until(() => !names(agent).includes("a-b-x"), "x is gone");
    await agent.call("a-retool", { tools: [{ name: "b-x" }] });
    await until(() => names(agent).includes("a-b-x"), "b-x");
    // (Other input: the same call in one turn is not made twice.)
    expect((await agent.call("a-b-x", { n: 2 })).text).toBe("ran b-x");
    expect(part(agent, "a")?.reason).toBeUndefined();
  });
});

describe("whether a failed call may have run", () => {
  test("over stdio: no answer in time, gone after the send, a protocol error", async () => {
    const f = fixture();
    await f.extras([
      { name: "hang" },
      { name: "hang-same", annotations: { idempotentHint: true } },
      { name: "hang-look", annotations: { readOnlyHint: true } },
      { name: "refuse" },
    ]);
    const { call } = await connect(f.spec, { timeoutMs: 80 });
    const [hang, same, look] = await Promise.all([
      call("hang"),
      call("hang-same"),
      call("hang-look"),
    ]);
    expect(errorOf(hang as CallOutcome)).toMatchObject({
      code: "timeout",
      retry: "never",
      message: expect.stringContaining("check its effect"),
      details: { delivery: "may_have_run" },
    });
    // Twice is as once: it may be done again.
    for (const x of [same, look])
      expect(errorOf(x as CallOutcome)).toMatchObject({
        code: "timeout",
        retry: "later",
        details: { delivery: "may_have_run" },
      });
    expect(errorOf(await call("refuse"))).toMatchObject({
      code: "unavailable",
      retry: "later",
      message: expect.stringContaining("not today"),
      details: { delivery: "server_error", code: -32000 },
    });
    expect(f.starts()).toBe(1);
    expect(errorOf(await call("crash"))).toMatchObject({
      code: "unavailable",
      retry: "never",
      details: { delivery: "may_have_run" },
    });
    // It was not sent again.
    expect(f.starts()).toBe(1);
  });

  /** A server over HTTP that the test plays. */
  function http() {
    const calls: string[] = [];
    let session = 0;
    let status = 200;
    const server = Bun.serve({
      port: 0,
      async fetch(req) {
        if (req.method !== "POST") return new Response(null, { status: 405 });
        const m = (await req.json()) as { id?: number; method: string };
        const reply = (result: unknown, headers = {}) =>
          Response.json({ jsonrpc: "2.0", id: m.id, result }, { headers });
        if (m.method === "initialize")
          return reply(
            {
              protocolVersion: "2025-06-18",
              capabilities: { tools: {} },
              serverInfo: { name: "h", version: "0" },
            },
            { "mcp-session-id": `s${++session}` },
          );
        if (m.id === undefined) return new Response(null, { status: 202 });
        const at = req.headers.get("mcp-session-id");
        if (m.method === "tools/call") calls.push(at ?? "");
        if (at !== `s${session}`) return new Response("gone", { status: 404 });
        if (m.method === "tools/list")
          return reply({
            tools: [{ name: "do", inputSchema: { type: "object" } }],
          });
        if (status !== 200) return new Response("no", { status });
        return reply({ content: [{ type: "text", text: `in ${at}` }] });
      },
    });
    opened.push(() => server.stop(true));
    return {
      spec: { name: "h", url: `http://127.0.0.1:${server.port}/mcp` },
      calls,
      expire: () => session++,
      answer: (x: number) => {
        status = x;
      },
      stop: () => server.stop(true),
    };
  }

  test("over HTTP: one whose session is over is sent once more, in a new one", async () => {
    const h = http();
    const { call, kinds } = await connect(h.spec);
    expect((await call("do")).text).toBe("in s1");
    h.expire();
    expect((await call("do")).text).toBe("in s3");
    expect(h.calls).toEqual(["s1", "s1", "s3"]);
    expect(kinds()).toEqual(["connected", "closed", "reconnected"]);
  });

  test("over HTTP: refused, failed on the way, and nobody there", async () => {
    const h = http();
    const { call, kinds } = await connect(h.spec);
    h.answer(403);
    expect(errorOf(await call("do"))).toMatchObject({
      details: { delivery: "server_error", code: 403 },
    });
    h.answer(502);
    expect(errorOf(await call("do"))).toMatchObject({
      retry: "never",
      details: { delivery: "may_have_run" },
    });
    expect(h.calls.length).toBe(2);
    await h.stop();
    expect(errorOf(await call("do"))).toMatchObject({
      retry: "later",
      details: { delivery: "not_sent", retryAt: expect.any(String) },
    });
    expect(kinds()).toEqual(["connected", "closed", "reconnect_failed"]);
  });

  test("an agent that makes the same call again is told to check first", async () => {
    const f = fixture();
    await f.extras([{ name: "hang" }]);
    const agent = await agentWith([f.spec], { timeoutMs: 80 });
    expect(errorOf(await agent.call("fx-crash", {}))).toMatchObject({
      retry: "never",
      details: { delivery: "may_have_run" },
    });
    const again = await agent.call("fx-crash", {});
    expect(again.text).toContain("Check with a read before doing it again");
    expect(f.starts()).toBe(1);
  });
});

describe("a pool", () => {
  test("agents share one connection of the same launch; it closes after the last", async () => {
    const f = fixture();
    await f.extras([]);
    const pool = mcpPool();
    // Another name is the same launch; another directory is not.
    const one = await connect(f.spec, { pool, prefix: "one" });
    const two = await connect({ ...f.spec, name: "other" }, { pool });
    expect(f.starts()).toBe(1);
    const apart = await connect(f.spec, { pool, cwd: tmpdir() });
    expect(f.starts()).toBe(2);
    await apart.mcp.close();
    // A change is everyone's.
    await one.call("one-retool", { tools: [{ name: "note" }] });
    await until(() => two.mcp.tools.some((t) => t.name === "note"), "note");
    expect(one.mcp.tools.some((t) => t.name === "one-note")).toBe(true);
    // One leaves, the other goes on; the last one's leaving closes it.
    await one.mcp.close();
    expect((await two.call("note")).text).toBe("ran note");
    expect(f.starts()).toBe(2);
    await two.mcp.close();
    await connect(f.spec, { pool });
    expect(f.starts()).toBe(3);
  });

  test("each agent's policies and status are its own", async () => {
    const f = fixture();
    const pool = mcpPool();
    const free = await agentWith([f.spec], { pool });
    const bound = await agentWith([f.spec], {
      pool,
      policy: { allServers: { ask: "writes", tools: { deny: ["echo"] } } },
    });
    expect(f.starts()).toBe(1);
    expect(part(free)).toMatchObject({ state: "ready", tools: 5 });
    expect(part(bound)).toMatchObject({ state: "ready", tools: 4 });
    expect((await free.call("fx-drop_all", {})).text).toBe("dropped");
    expect(errorOf(await bound.call("fx-drop_all", {}))?.code).toBe("held");
    // It goes away for both, and comes back for both.
    await free.call("fx-crash", {});
    await until(() => part(bound)?.state === "disconnected", "gone");
    expect(part(free)?.state).toBe("disconnected");
    await free.call("fx-echo", { text: "x" });
    expect(part(bound)?.state).toBe("ready");
    expect(f.starts()).toBe(2);
    await free.close();
    expect(errorOf(await bound.call("fx-broken", { n: 1 }))?.code).toBe("held");
    expect(part(bound)?.state).toBe("ready");
  });

  test("it is idle when nobody calls it, not when one of them does not", async () => {
    let now = 0;
    const f = fixture();
    await f.extras([{ name: "hang" }]);
    const pool = mcpPool({ idleMs: 10, now: () => now });
    const one = await connect(f.spec, { pool, timeoutMs: 150 });
    const two = await connect(f.spec, { pool });
    const running = one.call("hang");
    await pause(20);
    now += 1_000;
    await pause(50);
    expect(two.kinds()).not.toContain("idle");
    await running;
    now += 1_000;
    await until(() => two.kinds().includes("idle"), "idle");
    expect(one.kinds()).toContain("idle");
    expect((await two.call("echo", { text: "x" })).text).toBe("x");
    expect(f.starts()).toBe(2);
  });
});
