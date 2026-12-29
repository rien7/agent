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
} from "../src/external.ts";
import { createAgent } from "../src/index.ts";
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
      await expect(byName.crash?.run({}, ctx)).rejects.toThrow("fx:");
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
      const names = (parts?.tools ?? []).map((t) =>
        "name" in t ? t.name : "",
      );
      expect(names).toContain("multi-one-echo");
      expect(names).toContain("multi-two-echo");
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

  test("a broken plugin fails when loaded", async () => {
    const bad = await pluginDir({ name: "Not Valid" });
    await expect(loadPlugin(bad)).rejects.toThrow("name must be");
    const outside = await pluginDir({ name: "p", skills: "../elsewhere" });
    await expect(loadPlugin(outside)).rejects.toThrow("outside the plugin");
    // A link inside that leads outside is outside too.
    const linked = await pluginDir({ name: "p", instructions: "link.md" });
    await symlink(tmpdir(), join(linked, "link.md"));
    await expect(loadPlugin(linked)).rejects.toThrow("outside the plugin");
    const needs = await pluginDir({
      name: "p",
      mcpServers: { s: { url: `https://x.test/${v("TOKEN")}` } },
    });
    await expect(loadPlugin(needs, { env: {} })).rejects.toThrow(
      `needs ${v("TOKEN")}`,
    );
    const sse = await pluginDir({
      name: "p",
      mcpServers: { s: { type: "sse", url: "https://x.test" } },
    });
    await expect(loadPlugin(sse)).rejects.toThrow("not supported");
  });

  test("loadPlugins reads every plugin folder", async () => {
    const root = await mkdtemp(join(tmpdir(), "plugins-"));
    const a = await pluginDir({ name: "a-one" });
    const b = await pluginDir({ name: "b-two" });
    const { rename } = await import("node:fs/promises");
    await rename(a, join(root, "a"));
    await rename(b, join(root, "b"));
    await mkdir(join(root, "not-a-plugin"));
    const all = await loadPlugins(root, { env: {} });
    expect(all.map((p) => p.name)).toEqual(["a-one", "b-two"]);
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
