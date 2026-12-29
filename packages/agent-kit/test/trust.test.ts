import { afterEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import {
  appendFile,
  chmod,
  mkdir,
  realpath,
  rm,
  symlink,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createInbox,
  createMemoryStore,
  type Stream,
} from "@rien7/agent-inbox";
import { createTelemetry, memorySink } from "@rien7/agent-telemetry";
import type { CallOutcome } from "@rien7/agent-tools";
import {
  type LoadPluginOptions,
  loadPlugin,
  mcpPlugin,
  mcpPool,
} from "../src/external.ts";
import {
  type Agent,
  type AgentEvent,
  type AgentOptions,
  type AgentPlugin,
  createAgent,
  memoryKv,
  memoryTrust,
  TrustError,
  type TrustStore,
} from "../src/index.ts";
import { scriptedAdapter } from "../src/testing.ts";
import { trustContract } from "../src/testkit.ts";
import { subjectOf } from "../src/trust-subject.ts";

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
const until = async (cond: () => boolean, what: string, ms = 4_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};

/** What a test opened, closed whatever became of it. */
const opened: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  for (const close of opened.splice(0).reverse()) await close();
});
const folder = async () => {
  const dir = await realpath(mkdtempSync(join(tmpdir(), "trust test-")));
  opened.push(() => rm(dir, { recursive: true, force: true }));
  return dir;
};

/** A plugin directory with one stdio server, `s`, that leaves a mark each time it starts. */
async function plugin(env: Record<string, string> = {}) {
  const dir = await folder();
  const file = join(dir, "server.ts");
  const LOG = join(await folder(), "log");
  const root = (p: string) => `\${PLUGIN_ROOT}/${p}`;
  await writeFile(file, `import ${JSON.stringify(SERVER)};\n`);
  await writeFile(join(dir, "plugin.json"), JSON.stringify({ name: "pl" }));
  await writeFile(
    join(dir, "mcp.json"),
    JSON.stringify({
      mcpServers: {
        s: {
          command: process.execPath,
          args: [root("server.ts")],
          env: { LOG, ...env },
        },
      },
    }),
  );
  return {
    dir,
    edit: () => appendFile(file, "// edited\n"),
    load: (o: LoadPluginOptions = {}) => loadPlugin(dir, o),
    starts: () =>
      existsSync(LOG) ? readFileSync(LOG, "utf8").split("\n").length - 1 : 0,
  };
}
const REF = { plugin: "pl", id: "server:s" };

async function agentWith(
  plugins: AgentPlugin[],
  more: Partial<AgentOptions> = {},
) {
  const inbox = createInbox({ store: createMemoryStore() });
  await inbox.saveStream(CHAT);
  const agent = await createAgent({
    id: "a",
    inbox,
    runtime: scriptedAdapter(),
    chat: "chat",
    plugins,
    wake: { quietMs: 5, maxWaitMs: 20 },
    run: { noticeMs: 5, tickMs: 0 },
    ...more,
  });
  opened.push(() => agent.close());
  const events: AgentEvent[] = [];
  agent.on((e) => events.push(e));
  await agent.start();
  await inbox.append(
    "chat",
    { author: "p", body: { text: "hi" } },
    { basis: null },
  );
  await until(() => agent.run.current()?.state === "active", "turn");
  let n = 0;
  return Object.assign(agent, {
    events,
    /** Each call its own: the same call twice in a turn is one. */
    echo: (tool = "pl-echo") => agent.call(tool, { text: `x${n++}` }),
  });
}
const part = (agent: Agent, id = REF.id) =>
  agent
    .plugins()
    .flatMap((p) => p.parts)
    .find((p) => p.id === id);
const tools = (agent: Agent) =>
  agent
    .tools()
    .map((t) => t.tool.name)
    .filter((n) => n.startsWith("pl-"));
const errorOf = (o: CallOutcome) => (o.result.ok ? null : o.result.error);
const problem = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof TrustError) return e.reason;
    throw e;
  }
  return null;
};
/** A person looks at it, and approves it. */
const approve = async (agent: Agent, ref = REF) => {
  const { hash } = await agent.trustSubject(ref);
  await agent.trust(ref, { hash, by: "p" });
  return hash;
};
const NOT_APPROVED = { state: "needs_approval", reason: "untrusted" };
const ready = (agent: Agent) =>
  until(() => part(agent)?.state === "ready", "ready");

describe("the trust store contract: memoryTrust", () => {
  trustContract((name, fn) => test(name, fn), memoryTrust);
});

describe("a server nobody approved", () => {
  test("is not started and gives nothing; once a person approves it, it is", async () => {
    const f = await plugin({ INSTRUCTIONS: "Use it well." });
    const trust = memoryTrust();
    const agent = await agentWith([await f.load({ trust })]);
    expect(part(agent)).toMatchObject({ ...NOT_APPROVED, trustable: true });
    expect(part(agent)?.tools).toBeUndefined();
    expect(tools(agent)).toEqual([]);
    expect(await agent.reconnect(REF)).toBe("failed");
    expect(part(agent)).toMatchObject(NOT_APPROVED);
    expect(f.starts()).toBe(0);

    const subject = await agent.trustSubject(REF);
    expect(subject).toMatchObject({
      command: process.execPath,
      args: [join(f.dir, "server.ts")],
      cwd: f.dir,
      env: ["LOG"].concat("INSTRUCTIONS").sort(),
      files: [{ path: "server.ts", hash: expect.stringMatching(/^\w{64}$/) }],
    });
    expect(f.starts()).toBe(0);
    await agent.trust(REF, { hash: subject.hash, by: "someone" });
    expect(part(agent)?.state).toBe("starting");
    expect(trust.data.get(subject.hash)).toMatchObject({ by: "someone" });
    await ready(agent);
    expect(part(agent)).toMatchObject({ tools: 4 });
    await until(() => tools(agent).length === 4, "tools");
    expect((await agent.echo()).text).toContain("x");
    expect(f.starts()).toBe(1);

    // Who has the store has the approval.
    const next = await agentWith([await f.load({ trust })]);
    expect(part(next)?.state).toBe("ready");
  });

  test("shows nothing of what was kept of it before", async () => {
    const f = await plugin();
    const cache = memoryKv();
    await agentWith([await f.load({ cache })]);
    expect(cache.data.size).toBe(1);
    const trust = memoryTrust();
    const agent = await agentWith([await f.load({ cache, trust })]);
    expect(part(agent)).toMatchObject(NOT_APPROVED);
    expect(tools(agent)).toEqual([]);
    expect(JSON.stringify(agent.events)).not.toContain("pl-echo");
    // Approved, its tools are known: it starts with the first call.
    await approve(agent);
    await until(() => part(agent)?.state === "idle", "idle");
    await until(() => tools(agent).length === 4, "tools");
    expect(f.starts()).toBe(1);
    expect((await agent.echo()).text).toContain("x");
    expect(f.starts()).toBe(2);
  });

  test("without a store nothing changes", async () => {
    const f = await plugin();
    const agent = await agentWith([await f.load()]);
    expect(part(agent)?.state).toBe("ready");
    expect(part(agent)?.trustable).toBeUndefined();
    expect(await problem(agent.trustSubject(REF))).toBe("not_found");
    expect(await problem(agent.trust(REF, { hash: "x", by: "p" }))).toBe(
      "not_found",
    );
    expect(await problem(agent.untrust(REF))).toBe("not_found");
    await f.edit();
    expect((await agent.echo()).text).toContain("x");
  });

  test("a server given in code needs it too; one over HTTP runs nothing here", async () => {
    const LOG = join(await folder(), "log");
    const trust = memoryTrust();
    const agent = await agentWith([
      mcpPlugin(
        "m",
        [
          {
            name: "s",
            command: process.execPath,
            args: [SERVER],
            env: { LOG },
          },
          { name: "far", url: "http://127.0.0.1:1/mcp" },
        ],
        { trust },
      ),
    ]);
    expect(part(agent)).toMatchObject(NOT_APPROVED);
    expect(part(agent, "server:far")).toMatchObject({
      state: "failed",
      reason: "connect_failed",
    });
    expect(part(agent, "server:far")?.trustable).toBeUndefined();
    expect(existsSync(LOG)).toBe(false);
    const ref = { plugin: "m", id: REF.id };
    expect((await agent.trustSubject(ref)).files).toEqual([]);
    await approve(agent, ref);
    await ready(agent);
    expect(existsSync(LOG)).toBe(true);
  });
});

describe("an approval", () => {
  test("is of what was seen: a file edited since fails it", async () => {
    const f = await plugin();
    const trust = memoryTrust();
    const agent = await agentWith([await f.load({ trust })]);
    const { hash } = await agent.trustSubject(REF);
    await f.edit();
    expect(await problem(agent.trust(REF, { hash, by: "p" }))).toBe("changed");
    expect(trust.data.size).toBe(0);
    expect(part(agent)).toMatchObject(NOT_APPROVED);
    // Seen as it is now, it is good; though that is not what was refused at first.
    expect(await approve(agent)).not.toBe(hash);
    expect(part(agent)?.state).toBe("starting");
    await ready(agent);
    expect(f.starts()).toBe(1);
  });

  test("is not of a file edited later: it goes on while it runs, and needs another at its next start", async () => {
    let now = Date.now();
    const f = await plugin();
    const trust = memoryTrust();
    const loaded = await f.load({ trust, idleMs: 20 });
    const agent = await agentWith([
      {
        ...loaded,
        setup: (ctx) => loaded.setup({ ...ctx, now: () => new Date(now) }),
      },
    ]);
    const first = await approve(agent);
    await ready(agent);
    await f.edit();
    expect((await agent.echo()).text).toContain("x");
    now += 1_000;
    await until(() => part(agent)?.state === "idle", "idle");
    const failed = errorOf(await agent.echo());
    expect(failed).toMatchObject({
      code: "unavailable",
      retry: "later",
      details: { delivery: "not_sent", reason: "needs_approval" },
    });
    expect(part(agent)).toMatchObject(NOT_APPROVED);
    await until(() => tools(agent).length === 0, "no tools");
    expect(f.starts()).toBe(1);
    expect(await approve(agent)).not.toBe(first);
    // Its tools are known: the next call starts it.
    await until(() => part(agent)?.state === "idle", "idle again");
    expect((await agent.echo()).text).toContain("x");
    expect(f.starts()).toBe(2);
  });

  test("revoked, it stops, and its tools are gone, for all with the store", async () => {
    const f = await plugin();
    const trust = memoryTrust();
    const one = await agentWith([await f.load({ trust })]);
    const two = await agentWith([await f.load({ trust })]);
    // The one hears what the other was told.
    await approve(one);
    await Promise.all([ready(one), ready(two)]);
    await until(() => tools(one).length === 4, "tools");
    // What runs is revoked though the file is another one by now.
    await f.edit();
    await one.untrust(REF);
    expect(trust.data.size).toBe(0);
    for (const agent of [one, two]) {
      expect(part(agent)).toMatchObject(NOT_APPROVED);
      await until(() => tools(agent).length === 0, "no tools");
      expect(await agent.reconnect(REF)).toBe("failed");
    }
    expect(f.starts()).toBe(2);
  });

  test("revoked while it starts, it does not come up", async () => {
    const f = await plugin();
    const trust = memoryTrust();
    const agent = await agentWith([await f.load({ trust })]);
    await approve(agent);
    await until(() => f.starts() === 1, "the start");
    await agent.untrust(REF);
    await agent.reconnect(REF);
    expect(part(agent)).toMatchObject(NOT_APPROVED);
    expect(tools(agent)).toEqual([]);
  });

  test("the agent closed while it is looked at, it is not started", async () => {
    const f = await plugin();
    const inner = memoryTrust();
    const gate = Promise.withResolvers<void>();
    let asked = false;
    let wait = false;
    const trust: TrustStore = {
      ...inner,
      get: async (hash) => {
        if (wait) {
          asked = true;
          await gate.promise;
        }
        return inner.get(hash);
      },
    };
    const agent = await agentWith([await f.load({ trust })]);
    wait = true;
    await approve(agent);
    await until(() => asked, "the look");
    await agent.close();
    gate.resolve();
    await new Promise((r) => setTimeout(r, 300));
    expect(f.starts()).toBe(0);
  });

  test("a store or a file that cannot be read is no approval", async () => {
    const f = await plugin();
    const inner = memoryTrust();
    let broken = true;
    const trust: TrustStore = {
      ...inner,
      get: async (hash) => {
        if (broken) throw new Error("no store");
        return inner.get(hash);
      },
    };
    const agent = await agentWith([await f.load({ trust })]);
    expect(part(agent)).toMatchObject({
      state: "failed",
      reason: "connect_failed",
    });
    expect(f.starts()).toBe(0);
    broken = false;
    expect(await agent.reconnect(REF)).toBe("failed");
    expect(part(agent)).toMatchObject(NOT_APPROVED);
    await rm(join(f.dir, "server.ts"));
    await symlink(join(f.dir, "server.ts"), join(f.dir, "server.ts"));
    expect((await agent.trustSubject(REF)).files).toEqual([]);
  });

  test("is not a plugin's to give: a worker's goes through the agent the host has", async () => {
    const f = await plugin();
    const trust = memoryTrust();
    const loaded = await f.load({ trust });
    let worker: Agent | undefined;
    let given: string[] = [];
    const lead = await agentWith([
      {
        name: "boss",
        async setup(ctx) {
          given = Object.keys(ctx);
          worker = await ctx.spawn({ id: "w", plugins: [loaded] });
          return {};
        },
      },
    ]);
    const w = worker as Agent;
    opened.push(() => w.close());
    expect(given.filter((k) => /trust|approved/i.test(k))).toEqual([]);
    const { hash } = await lead.trustSubject(REF, { agent: "w" });
    expect(await problem(w.trustSubject(REF))).toBe("host_only");
    expect(await problem(w.trust(REF, { hash, by: "w" }))).toBe("host_only");
    expect(await problem(w.untrust(REF))).toBe("host_only");
    expect(await problem(lead.trust(REF, { hash, by: "p" }))).toBe("not_found");
    expect(trust.data.size).toBe(0);
    await lead.trust(REF, { hash, by: "p" }, { agent: "w" });
    await ready(w);
    await lead.untrust(REF, { agent: "w" });
    expect(part(w)).toMatchObject(NOT_APPROVED);
  });
});

describe("a pool", () => {
  test("does not reuse a connection of what was approved before for what is now", async () => {
    const f = await plugin();
    const trust = memoryTrust();
    const pool = mcpPool();
    const one = await agentWith([await f.load({ trust, pool })]);
    await approve(one);
    await ready(one);
    const same = await agentWith([await f.load({ trust, pool })]);
    expect(part(same)?.state).toBe("ready");
    expect(f.starts()).toBe(1);
    await f.edit();
    const two = await agentWith([await f.load({ trust, pool })]);
    expect(part(two)).toMatchObject(NOT_APPROVED);
    await approve(two);
    await ready(two);
    expect(f.starts()).toBe(2);
    // Nor with who asks for no approval, or has another's.
    const free = await agentWith([await f.load({ pool })]);
    expect(part(free)?.state).toBe("ready");
    expect(f.starts()).toBe(3);
    const other = await agentWith([
      await f.load({ pool, trust: memoryTrust() }),
    ]);
    expect(part(other)).toMatchObject(NOT_APPROVED);
    expect((await one.echo()).text).toContain("x");
  });
});

describe("what is approved", () => {
  const spec = (command: string, args: string[] = [], env = {}) => ({
    name: "s",
    command,
    args,
    env,
  });

  test("another command, argument, directory, or value in the environment is another", async () => {
    const root = await folder();
    await mkdir(join(root, "sub"));
    const of = async (s: ReturnType<typeof spec>, cwd = root) =>
      (await subjectOf(s, { cwd, root })).hash;
    const hashes = await Promise.all([
      of(spec("sh", ["-c", "true"], { A: "1", B: "2" })),
      of(spec("ls", ["-c", "true"], { A: "1", B: "2" })),
      of(spec("sh", ["-c true"], { A: "1", B: "2" })),
      of(spec("sh", ["-c", "true"], { A: "1", B: "3" })),
      of(spec("sh", ["-c", "true"], { A: "1", C: "2" })),
      of(spec("sh", ["-c", "true"], { A: "1", B: "2" }), join(root, "sub")),
    ]);
    expect(new Set(hashes).size).toBe(hashes.length);
    expect(await of(spec("sh", ["-c", "true"], { B: "2", A: "1" }))).toBe(
      hashes[0] as string,
    );
  });

  test("the program is the one found now: another before it on the path is another", async () => {
    const root = await folder();
    const [a, b] = [join(root, "a"), join(root, "b")];
    for (const d of [a, b]) await mkdir(d);
    const env = { PATH: `${a}:${b}` };
    const of = () => subjectOf(spec("tool", [], env), { cwd: root, root });
    expect((await of()).command).toBe("tool");
    await writeFile(join(b, "tool"), "#!/bin/sh\n");
    await chmod(join(b, "tool"), 0o755);
    const was = await of();
    expect(was.command).toBe(join(b, "tool"));
    expect(was.files.map((x) => x.path)).toEqual(["b/tool"]);
    await writeFile(join(a, "tool"), "#!/bin/sh\n");
    // Not one that can be run.
    expect((await of()).hash).toBe(was.hash);
    await chmod(join(a, "tool"), 0o755);
    expect((await of()).command).toBe(join(a, "tool"));
  });

  test("the plugin's files that the arguments name, however they do", async () => {
    const root = await folder();
    const outside = await folder();
    await mkdir(join(root, "dist"));
    await writeFile(join(root, "a b.js"), "1");
    await writeFile(join(root, "c.js"), "1");
    await writeFile(join(root, "dist", "d.js"), "1");
    await writeFile(join(root, "unnamed.js"), "1");
    await writeFile(join(outside, "far.js"), "1");
    await symlink(join(outside, "far.js"), join(root, "link.js"));
    await symlink("..", join(root, "dist", "up"));
    const files = async (...args: string[]) =>
      (await subjectOf(spec("sh", args), { cwd: root, root })).files;
    const paths = async (...args: string[]) =>
      (await files(...args)).map((x) => x.path);
    expect(await paths("c.js", "-y", "")).toEqual(["c.js"]);
    expect(await paths(`${root}/a b.js`)).toEqual(["a b.js"]);
    expect(await paths(`--import=${root}/c.js`)).toEqual(["c.js"]);
    expect(await paths(`file://${root}/c.js`)).toEqual(["c.js"]);
    expect(await paths("-c", `exec node "${root}/c.js" ./dist/d.js`)).toEqual([
      "c.js",
      "dist/d.js",
    ]);
    // A link is what it leads to; what is elsewhere is not the plugin's.
    expect(await paths("link.js")).toEqual(["link.js"]);
    expect(await paths(`${outside}/far.js`, "gone.js")).toEqual([]);
    const link = await files("link.js");
    await writeFile(join(outside, "far.js"), "2");
    expect(await files("link.js")).not.toEqual(link);
    // A directory is all that is in it.
    const dist = await files("dist");
    expect(dist.map((x) => x.path)).toEqual(["dist"]);
    await writeFile(join(root, "dist", "new.js"), "1");
    expect(await files("dist")).not.toEqual(dist);
    const all = await files(".");
    expect(all.map((x) => x.path)).toEqual(["."]);
    await writeFile(join(root, "unnamed.js"), "2");
    expect(await files(".")).not.toEqual(all);
  });

  test("no value of the environment is in the subject, the store, the events or telemetry", async () => {
    const VALUE = "a value nobody sees";
    const f = await plugin({ KEY: VALUE });
    const trust = memoryTrust();
    const cache = memoryKv();
    const store = memoryKv();
    const sink = memorySink();
    const agent = await agentWith([await f.load({ trust, cache })], {
      store,
      telemetry: createTelemetry({ sinks: [sink], content: "masked" }),
    });
    const subject = await agent.trustSubject(REF);
    expect(subject.env).toContain("KEY");
    await agent.trust(REF, { hash: subject.hash, by: "p" });
    await ready(agent);
    await agent.echo();
    await agent.untrust(REF);
    const status = JSON.stringify(agent.plugins());
    await agent.close();
    const telemetry = JSON.stringify(
      await Promise.all((await sink.traces()).map((t) => sink.events(t.trace))),
    );
    for (const kind of ["needs_approval", "approved", "revoked"])
      expect(telemetry).toContain(`pl.mcp.${kind}`);
    for (const said of [
      JSON.stringify(subject),
      JSON.stringify([...trust.data]),
      JSON.stringify([...cache.data]),
      JSON.stringify([...store.data]),
      JSON.stringify(agent.events),
      telemetry,
      status,
    ])
      expect(said).not.toContain(VALUE);
  });
});
