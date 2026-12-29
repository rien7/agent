import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createInbox,
  createMemoryStore,
  type Stream,
} from "@rien7/agent-inbox";
import { invoke, onlyEffects } from "@rien7/agent-tools";
import {
  connectMcp,
  loadPlugin,
  loadPlugins,
  type McpEvent,
  mcpPlugin,
  PluginLoadError,
} from "../src/external.ts";
import {
  type AgentEvent,
  type AgentPlugin,
  createAgent,
  type PluginParts,
} from "../src/index.ts";
import { scriptedAdapter } from "../src/testing.ts";

/** `${…}` as the loader reads it. */
const v = (name: string) => `$${"{"}${name}}`;

const SERVER = join(import.meta.dir, "fixtures", "mcp-server.ts");

const until = async (cond: () => boolean, what: string, ms = 5_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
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
const fast = {
  wake: { quietMs: 5, maxWaitMs: 20 },
  run: { noticeMs: 5, tickMs: 0 },
};

/** The tools of a plugin's parts, sets and single ones alike. */
const toolNames = (parts: PluginParts | undefined) =>
  (parts?.tools ?? []).flatMap((t) =>
    "name" in t
      ? [t.name]
      : (typeof t.tools === "function" ? t.tools() : t.tools).map(
          (x) => x.name,
        ),
  );

/** A plugin directory in the common layout. */
async function pluginDir(
  manifest: Record<string, unknown> = { name: "tools-x" },
) {
  const dir = await mkdtemp(join(tmpdir(), "plugin-"));
  await mkdir(join(dir, ".claude-plugin"));
  await writeFile(
    join(dir, ".claude-plugin", "plugin.json"),
    JSON.stringify(manifest),
  );
  await mkdir(join(dir, "skills", "fetching"), { recursive: true });
  await writeFile(
    join(dir, "skills", "fetching", "SKILL.md"),
    "---\nname: fetching\ndescription: When fetching things.\n---\nUse echo first.\n",
  );
  await writeFile(
    join(dir, ".mcp.json"),
    JSON.stringify({
      mcpServers: {
        fixture: {
          command: process.execPath,
          args: [`${v("PLUGIN_ROOT")}/server.ts`],
          env: { GREETING: v("GREETING:-hello ") },
        },
      },
    }),
  );
  await writeFile(
    join(dir, "server.ts"),
    `await import(${JSON.stringify(SERVER)});\n`,
  );
  await writeFile(join(dir, "INSTRUCTIONS.md"), "X MECHANISM\n");
  return dir;
}

describe("external MCP tools", () => {
  test("a server's tools as kit tools: effects from annotations, names made valid, results and errors", async () => {
    const mcp = await connectMcp(
      { name: "fx", command: process.execPath, args: [SERVER] },
      { prefix: "fx", effects: { broken: "read" } },
    );
    try {
      const byName = Object.fromEntries(mcp.tools.map((t) => [t.name, t]));
      expect(Object.keys(byName)).toEqual([
        "fx-echo",
        "fx-drop_all",
        "fx-broken",
        "fx-crash",
      ]);
      expect(byName["fx-echo"]?.effect).toBe("read");
      expect(byName["fx-echo"]?.external).toBeUndefined();
      expect(byName["fx-drop_all"]?.effect).toBe("destructive");
      expect(byName["fx-broken"]?.effect).toBe("read");
      expect(byName["fx-echo"]?.input.json()).toMatchObject({
        type: "object",
        required: ["text"],
      });
      const ctx = {
        call: { id: "c", tool: "fx-echo" },
        scope: {} as never,
        signal: new AbortController().signal,
        invoke: async () => ({ ok: true as const, value: null }),
      };
      expect(await byName["fx-echo"]?.run({ text: "hi" }, ctx)).toEqual({
        ok: true,
        value: "hi",
        text: "hi",
      });
      expect(await byName["fx-broken"]?.run({}, ctx)).toMatchObject({
        ok: false,
        error: {
          code: "internal",
          message: "no such thing",
          retry: "fix_input",
        },
      });
    } finally {
      await mcp.close();
    }
  });

  test("mcpPlugin: the server's tools go through the kit's policies", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(CHAT);
    const runtime = scriptedAdapter();
    const agent = await createAgent({
      id: "a",
      inbox,
      runtime,
      chat: "chat",
      toolPolicies: [
        onlyEffects({
          effects: ["read", "write"],
          external: true,
          reason: "not here",
        }),
      ],
      plugins: [
        mcpPlugin("ext", [
          { name: "fx", command: process.execPath, args: [SERVER] },
        ]),
      ],
      ...fast,
    });
    await agent.start();
    const names = agent.tools().map((t) => t.tool.name);
    expect(names).toContain("fx-echo");
    expect(names).toContain("fx-drop_all");
    await inbox.append(
      "chat",
      { author: "p", body: { text: "hi" } },
      { basis: null },
    );
    await until(() => agent.run.current()?.state === "active", "turn");
    expect((await agent.call("fx-echo", { text: "yo" })).text).toBe("yo");
    expect((await agent.call("fx-drop_all", {})).result).toMatchObject({
      ok: false,
      error: { code: "denied" },
    });
    expect((await agent.call("fx-echo", "not an object")).result).toMatchObject(
      { ok: false, error: { code: "invalid_input" } },
    );
    runtime.conversations
      .get("agent:a")
      ?.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => agent.run.current() === null, "idle");
    await agent.close();
  });
});

describe("plugin directories", () => {
  test("a server that goes away is connected to again at the next call; its stderr is told", async () => {
    const said: string[] = [];
    const events: McpEvent[] = [];
    const mcp = await connectMcp(
      { name: "fx", command: process.execPath, args: [SERVER] },
      { onStderr: (t) => said.push(t), onEvent: (e) => events.push(e) },
    );
    try {
      const byName = Object.fromEntries(mcp.tools.map((t) => [t.name, t]));
      const ctx = {
        call: { id: "c", tool: "x" },
        scope: {} as never,
        signal: new AbortController().signal,
        invoke: async () => ({ ok: true as const, value: null }),
      };
      expect(await byName.crash?.run({}, ctx)).toMatchObject({
        ok: false,
        error: {
          code: "unavailable",
          message: expect.stringContaining("fx:"),
          details: { delivery: "may_have_run" },
        },
      });
      expect(said.join("")).toContain("crashing now");
      expect(await byName.echo?.run({ text: "back" }, ctx)).toMatchObject({
        ok: true,
        text: "back",
      });
    } finally {
      await mcp.close();
    }
    const kinds = events.map((e) => e.kind);
    expect(kinds[0]).toBe("connected");
    expect(events[0]).toMatchObject({
      server: "fx",
      tools: expect.arrayContaining(["echo", "crash"]),
    });
    expect(kinds).toContain("stderr");
    expect(kinds).toContain("closed");
    expect(kinds).toContain("reconnected");
    expect(kinds.filter((k) => k === "closed").length).toBe(1);
  });

  test("a plugin with more than one server names its tools by server", async () => {
    const dir = await pluginDir({ name: "multi" });
    const one = {
      command: process.execPath,
      args: [`${v("PLUGIN_ROOT")}/server.ts`],
    };
    await writeFile(
      join(dir, ".mcp.json"),
      JSON.stringify({ mcpServers: { one, two: one } }),
    );
    const parts = await (await loadPlugin(dir, { env: {} })).setup?.(
      {} as never,
    );
    try {
      expect(toolNames(parts)).toContain("multi-one-echo");
      expect(toolNames(parts)).toContain("multi-two-echo");
    } finally {
      await parts?.close?.();
    }
  });

  test("loadPlugin: manifest, prefixed skills and tools, instructions, expanded server specs", async () => {
    const dir = await pluginDir();
    const plugin = await loadPlugin(dir, { env: {} });
    expect(plugin.name).toBe("tools-x");
    expect(plugin.servers).toEqual([
      {
        name: "fixture",
        command: process.execPath,
        args: [`${dir}/server.ts`],
        env: { GREETING: "hello " },
      },
    ]);
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(CHAT);
    const runtime = scriptedAdapter();
    const agent = await createAgent({
      id: "a",
      inbox,
      runtime,
      chat: "chat",
      plugins: [plugin],
      ...fast,
    });
    await agent.start();
    expect(agent.tools().map((t) => t.tool.name)).toContain("tools-x-echo");
    await inbox.append(
      "chat",
      { author: "p", body: { text: "hi" } },
      { basis: null },
    );
    await until(() => agent.run.current()?.state === "active", "turn");
    const c = runtime.conversations.get("agent:a");
    const opening = c?.host.opens[0]?.opening;
    const text = opening?.kind === "option" ? opening.text : "";
    expect(text).toContain("X MECHANISM");
    expect(text).toContain("- tools-x-fetching: When fetching things.");
    // In chat mode the agent is told that only what it posts is read.
    expect(text).toContain("reaches nobody there");
    expect((await agent.call("tools-x-echo", { text: "you" })).text).toBe(
      "hello you",
    );
    expect(
      (await agent.call("skill_read", { name: "tools-x-fetching" })).text,
    ).toContain("Use echo first.");
    c?.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => agent.run.current() === null, "idle");
    await agent.close();
  });

  test("only a manifest that cannot be read, or a bad name, fails the load", async () => {
    const bad = await pluginDir({ name: "Not Valid" });
    const e = await loadPlugin(bad).catch((x: unknown) => x);
    expect(e).toBeInstanceOf(PluginLoadError);
    expect(e).toMatchObject({ reason: "name_invalid" });
    const none = await mkdtemp(join(tmpdir(), "plugin-"));
    await expect(loadPlugin(none)).rejects.toMatchObject({
      reason: "manifest_unreadable",
    });
    // Agent Plugins names may have dots; tools and skills take a hyphen.
    const dotted = await loadPlugin(await pluginDir({ name: "a.b" }), {
      env: {},
    });
    expect(dotted.name).toBe("a.b");
  });

  test("any other wrong part is left out and listed: the rest load", async () => {
    const outside = await loadPlugin(
      await pluginDir({ name: "p", skills: "../elsewhere" }),
      { env: {} },
    );
    expect(outside.parts).toContainEqual(
      expect.objectContaining({
        id: "skills:../elsewhere",
        state: "failed",
        reason: "path_outside",
      }),
    );
    expect(outside.servers.map((s) => s.name)).toEqual(["fixture"]);
    // A link inside that leads outside is outside too.
    const linkedDir = await pluginDir({ name: "p", instructions: "link.md" });
    await symlink(tmpdir(), join(linkedDir, "link.md"));
    const linked = await loadPlugin(linkedDir, { env: {} });
    expect(linked.parts).toContainEqual(
      expect.objectContaining({ id: "instructions", reason: "path_outside" }),
    );
    const needs = await loadPlugin(
      await pluginDir({
        name: "p",
        mcpServers: {
          token: { url: `https://x.test/${v("TOKEN")}` },
          sse: { type: "sse", url: "https://x.test" },
          neither: { args: [] },
          fine: { type: "streamable-http", url: "https://y.test/mcp" },
        },
      }),
      { env: {} },
    );
    expect(needs.servers.map((s) => s.name)).toEqual(["fine"]);
    const byId = Object.fromEntries(needs.parts.map((p) => [p.id, p]));
    expect(byId["server:token"]).toMatchObject({
      kind: "mcp",
      name: "token",
      state: "needs_setup",
      reason: "missing_env",
      missing: ["TOKEN"],
    });
    expect(byId["server:sse"]).toMatchObject({
      state: "failed",
      reason: "transport_unsupported",
    });
    expect(byId["server:neither"]).toMatchObject({ reason: "spec_invalid" });
    // ${PLUGIN_DATA} comes from the host, or the server needs setup.
    const data = await pluginDir({
      name: "p",
      mcpServers: {
        s: { command: "x", args: [`${v("PLUGIN_DATA")}/db`] },
      },
    });
    expect((await loadPlugin(data)).parts[0]).toMatchObject({
      missing: ["PLUGIN_DATA"],
    });
    expect(
      (await loadPlugin(data, { dataDir: "/data/p" })).servers[0],
    ).toMatchObject({ args: ["/data/p/db"] });
  });

  test("what the kit does not run is listed as unsupported", async () => {
    const dir = await pluginDir({ name: "p", commands: "./cmds" });
    await mkdir(join(dir, "hooks"));
    await writeFile(join(dir, "hooks", "hooks.json"), "{}");
    await mkdir(join(dir, "agents"));
    const p = await loadPlugin(dir, { env: {} });
    expect(
      p.parts.filter((x) => x.state === "unsupported").map((x) => x.id),
    ).toEqual(["hooks", "commands", "agents"]);
  });

  test("the Agent Plugins layout: plugin.json and mcp.json at the root", async () => {
    const dir = await mkdtemp(join(tmpdir(), "plugin-"));
    await writeFile(
      join(dir, "plugin.json"),
      JSON.stringify({ $schema: "x", name: "ap", version: "1.0.0" }),
    );
    await writeFile(
      join(dir, "mcp.json"),
      JSON.stringify({
        $schema: "x",
        mcpServers: { s: { type: "stdio", command: "x", cwd: "./" } },
      }),
    );
    const p = await loadPlugin(dir, { env: {} });
    expect(p.servers).toEqual([{ name: "s", command: "x", args: [] }]);
    expect(p.about).toMatchObject({ version: "1.0.0", dir });
  });

  test("loadPlugins reads every plugin folder; a broken one says why", async () => {
    const root = await mkdtemp(join(tmpdir(), "plugins-"));
    const a = await pluginDir({ name: "a-one" });
    const b = await pluginDir({ name: "b-two" });
    const c = await pluginDir({ name: "Bad Name" });
    const { rename } = await import("node:fs/promises");
    await rename(a, join(root, "a"));
    await rename(b, join(root, "b"));
    await rename(c, join(root, "c"));
    await mkdir(join(root, "not-a-plugin"));
    const all = await loadPlugins(root, { env: {} });
    expect(all.map((p) => p.name)).toEqual(["a-one", "b-two", "c"]);
    const said: Record<string, unknown> = {};
    await all[2]?.setup({
      status: (id: string, f: unknown) => {
        said[id] = f;
      },
    } as never);
    expect(said.manifest).toMatchObject({
      state: "failed",
      reason: "name_invalid",
    });
  });
});

describe("plugin parts and policy", () => {
  const twoServers = async (name = "pp") => {
    const dir = await pluginDir({ name });
    await writeFile(
      join(dir, ".mcp.json"),
      JSON.stringify({
        mcpServers: {
          good: {
            command: process.execPath,
            args: [`${v("PLUGIN_ROOT")}/server.ts`],
            env: { INSTRUCTIONS: "GOOD HOW" },
          },
          gone: { command: join(dir, "no-such-command") },
        },
      }),
    );
    return dir;
  };
  const agentWith = async (plugin: AgentPlugin) => {
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(CHAT);
    const runtime = scriptedAdapter();
    const agent = await createAgent({
      id: "a",
      inbox,
      runtime,
      chat: "chat",
      plugins: [plugin],
      ...fast,
    });
    await agent.start();
    // Tools are called as a turn: one runs until `done`.
    await inbox.append(
      "chat",
      { author: "p", body: { text: "hi" } },
      { basis: null },
    );
    await until(() => agent.run.current()?.state === "active", "turn");
    const done = async () => {
      runtime.conversations
        .get("agent:a")
        ?.driver.emit({ kind: "turn_ended", outcome: "completed" });
      await until(() => agent.run.current() === null, "idle");
      await agent.close();
    };
    return { agent, done };
  };

  test("a server that cannot start is failed; the other serves; the agent lists both and tells each change", async () => {
    const plugin = await loadPlugin(await twoServers(), { env: {} });
    const { agent, done } = await agentWith(plugin);
    try {
      const seen: AgentEvent[] = [];
      const off = agent.on((e) => seen.push(e));
      const [status] = agent.plugins();
      expect(status?.plugin).toBe("pp");
      expect(status?.about?.dir).toBe(plugin.dir);
      const byId = Object.fromEntries(
        (status?.parts ?? []).map((p) => [p.id, p]),
      );
      expect(byId["server:good"]).toMatchObject({
        kind: "mcp",
        state: "ready",
        tools: 4,
      });
      expect(byId["server:gone"]).toMatchObject({
        state: "failed",
        reason: "connect_failed",
      });
      expect(byId["skill:fetching"]).toMatchObject({ state: "ready" });
      expect(byId.instructions).toMatchObject({ state: "ready" });
      expect(agent.tools().map((t) => t.tool.name)).toContain("pp-good-echo");
      expect((await agent.call("pp-good-echo", { text: "x" })).text).toBe("x");
      // The server goes away: its part says so, and comes back at the next call.
      await agent.call("pp-good-crash", {});
      await until(
        () =>
          agent.plugins()[0]?.parts.find((p) => p.id === "server:good")
            ?.state === "disconnected",
        "disconnected",
      );
      await agent.call("pp-good-echo", { text: "y" });
      expect(
        agent.plugins()[0]?.parts.find((p) => p.id === "server:good"),
      ).toMatchObject({ state: "ready" });
      const states = seen.flatMap((e) =>
        e.kind === "plugin" && e.id === "server:good" ? [e.part?.state] : [],
      );
      expect(states).toEqual(["disconnected", "ready"]);
      off();
    } finally {
      await done();
    }
  });

  test("the server's own instructions are the plugin's too", async () => {
    const plugin = await loadPlugin(await twoServers("ins"), { env: {} });
    const parts = await plugin.setup({} as never);
    try {
      const text =
        typeof parts.instructions === "function"
          ? await parts.instructions()
          : parts.instructions;
      expect(text).toContain("X MECHANISM");
      expect(text).toContain("GOOD HOW");
    } finally {
      await parts.close?.();
    }
  });

  test("policy: servers and tools left out, effects and asks, exposure; each listed", async () => {
    const plugin = await loadPlugin(await twoServers("pol"), {
      env: {},
      policy: [
        {
          servers: {
            gone: { enabled: false },
            good: {
              tools: { deny: ["crash"] },
              effects: { "drop.all": "write", broken: "read" },
              ask: "writes",
            },
          },
          skills: { deny: ["fetching"] },
        },
        // A second layer: stricter wins whatever the order.
        {
          servers: {
            good: {
              effects: { broken: "destructive" },
              exposure: "discover",
            },
          },
        },
      ],
    });
    const { agent, done } = await agentWith(plugin);
    try {
      const byId = Object.fromEntries(
        (agent.plugins()[0]?.parts ?? []).map((p) => [p.id, p]),
      );
      expect(byId["server:gone"]).toMatchObject({
        state: "off",
        reason: "policy",
      });
      expect(byId["server:good"]).toMatchObject({ state: "ready", tools: 3 });
      expect(byId["skill:fetching"]).toMatchObject({ state: "off" });
      // Found through the catalog, not carried.
      const carried = agent.tools().map((t) => t.tool.name);
      expect(carried).not.toContain("pol-good-echo");
      expect(carried).toContain("tools_search");
      // A read passes; a write is held (no approve here, so it stays held).
      expect((await agent.call("pol-good-echo", { text: "x" })).text).toBe("x");
      const held = await agent.call("pol-good-drop_all", {});
      expect(held.result).toMatchObject({
        ok: false,
        error: { code: "held" },
      });
      await expect(agent.call("pol-good-crash", {})).rejects.toThrow("no tool");
      expect(
        (await agent.call("skill_read", { name: "pol-fetching" })).text,
      ).not.toContain("Use echo first.");
    } finally {
      await done();
    }
  });

  test("a plugin the policy turns off gives nothing; its parts are listed off", async () => {
    const plugin = await loadPlugin(await twoServers("offp"), {
      env: {},
      policy: (name) => (name === "offp" ? { enabled: false } : undefined),
    });
    const { agent, done } = await agentWith(plugin);
    try {
      const parts = agent.plugins()[0]?.parts ?? [];
      expect(parts.map((p) => p.state)).toEqual(["off", "off", "off", "off"]);
      expect(agent.tools().map((t) => t.tool.name)).not.toContain(
        "offp-good-echo",
      );
    } finally {
      await done();
    }
  });

  test("mcpPlugin lists its servers the same way", async () => {
    const plugin = mcpPlugin("m", [
      { name: "fx", command: process.execPath, args: [SERVER] },
      { name: "nope", command: "/no/such/command" },
    ]);
    const { agent, done } = await agentWith(plugin);
    try {
      const states = Object.fromEntries(
        (agent.plugins()[0]?.parts ?? []).map((p) => [p.id, p.state]),
      );
      expect(states).toEqual({ "server:fx": "ready", "server:nope": "failed" });
      expect((await agent.call("fx-echo", { text: "x" })).text).toBe("x");
    } finally {
      await done();
    }
  });
});

describe("what a server's result reads as", () => {
  const RESULTS = join(import.meta.dir, "fixtures", "mcp-results.ts");

  test("structured content alone is read as JSON; blobs, links and audio are a line each, a resource's text is kept", async () => {
    const mcp = await connectMcp({
      name: "results",
      command: process.execPath,
      args: [RESULTS],
    });
    try {
      const read = async (name: string) => {
        const tool = mcp.tools.find((t) => t.name === name);
        if (!tool) throw new Error(`no tool ${name}`);
        return invoke(tool, {}, { scope: { reader: "a", turn: "t" } as never });
      };
      const structured = await read("structured");
      expect(structured.result).toMatchObject({
        ok: true,
        value: { items: [1, 2] },
      });
      expect(structured.text).toBe('{"items":[1,2]}');
      // Text, where there is any, says it itself.
      expect((await read("both")).text).toBe("two items");
      expect((await read("failed")).result).toMatchObject({
        ok: false,
        error: { message: '{"code":7}' },
      });
      // Far past what a result may hold, were it given as it is.
      const blob = await read("blob");
      expect(blob.result.ok).toBe(true);
      expect(blob.text).toBe(
        "[binary application/pdf, 400000 base64 chars] file:///report.pdf",
      );
      expect((await read("mixed")).text).toBe(
        [
          "line one\nline two",
          "[resource The report application/pdf] https://example.test/report.pdf",
          "[audio audio/wav, 8 base64 chars]",
        ].join("\n"),
      );
    } finally {
      await mcp.close();
    }
  });
});
