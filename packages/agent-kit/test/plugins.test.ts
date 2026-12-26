import { describe, expect, test } from "bun:test";
import type { HostTool } from "@botiverse/oar/mcp";
import { scriptedRuntime } from "@botiverse/oar/testing";
import { memoryContextStore } from "@rien7/agent-context";
import {
  createInbox,
  createMemoryStore,
  type Inbox,
  type InboxEvent,
  type Stream,
} from "@rien7/agent-inbox";
import type { RunEvent } from "@rien7/agent-run";
import {
  defineTool,
  denyNames,
  holdWhen,
  ok,
  s,
  type Tool,
  type ToolEvent,
} from "@rien7/agent-tools";
import {
  type AgentPlugin,
  type ApprovalRequest,
  asyncTool,
  createAgent,
  type KeyValue,
  withPrefix,
} from "../src/index.ts";
import { oarAdapter } from "../src/oar.ts";
import { reminders } from "../src/plugins/reminders.ts";
import { scriptedAdapter } from "../src/testing.ts";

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
const say = (inbox: Inbox, text: string) =>
  inbox.append("chat", { author: "p", body: { text } }, { basis: null });

const echo = (name: string, effect: "read" | "write" = "read"): Tool<unknown> =>
  defineTool({
    name,
    description: `${name} echoes`,
    input: s.object({ text: s.string() }),
    effect,
    run: ({ text }) => ok({ text }, `${name}:${text}`),
  }) as Tool<unknown>;

const plugin = (
  name: string,
  parts: Awaited<ReturnType<AgentPlugin["setup"]>>,
  requires?: string[],
): AgentPlugin => ({
  name,
  ...(requires ? { requires } : {}),
  setup: () => parts,
});

async function rig(o: Partial<Parameters<typeof createAgent>[0]> = {}) {
  const inbox = createInbox({ store: createMemoryStore() });
  await inbox.saveStream(CHAT);
  const runtime = scriptedAdapter();
  const agent = await createAgent({
    id: "a",
    inbox,
    runtime,
    chat: "chat",
    ...fast,
    ...o,
  });
  await agent.start();
  const conv = () => {
    const c = runtime.conversations.get("agent:a");
    if (!c) throw new Error("not attached");
    return c;
  };
  const turn = async (text = "hi") => {
    await say(inbox, text);
    await until(() => agent.run.current()?.state === "active", "turn");
  };
  const end = async () => {
    conv().driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => agent.run.current() === null, "idle");
  };
  return { inbox, runtime, agent, conv, turn, end };
}

describe("one call path", () => {
  test("the kit's and plugins' tool policies and events apply to the runtime's calls and agent.call alike", async () => {
    const events: [ToolEvent["kind"], string, string | undefined][] = [];
    const observed: string[] = [];
    const r = await rig({
      calls: {
        policies: [denyNames([{ match: /^danger$/, reason: "not here" }])],
        onEvent: (e, t) => events.push([e.kind, e.tool, t?.turn]),
      },
      plugins: [
        plugin("p", {
          tools: [
            {
              tools: [echo("safe"), echo("danger"), echo("w", "write")],
              scope: () => ({}),
            },
          ],
          toolPolicies: [
            {
              id: "no-writes",
              before: (_c, tool) =>
                tool.effect === "write"
                  ? { deny: "read only" }
                  : { allow: true },
            },
          ],
          observe: { tool: (e) => observed.push(`${e.kind}:${e.tool}`) },
        }),
      ],
    });
    // Between turns: denied, as a result.
    const idle = await r.conv().call("safe", { text: "x" });
    expect(idle.result).toMatchObject({ ok: false, error: { code: "denied" } });
    await r.turn();
    expect((await r.conv().call("safe", { text: "x" })).text).toBe("safe:x");
    expect((await r.conv().call("danger", { text: "x" })).result).toMatchObject(
      {
        ok: false,
        error: { code: "denied", message: "not here" },
      },
    );
    expect((await r.agent.call("danger", { text: "x" })).result).toMatchObject({
      ok: false,
      error: { code: "denied" },
    });
    expect((await r.agent.call("w", { text: "x" })).result).toMatchObject({
      ok: false,
      error: { message: "read only" },
    });
    const turnId = r.agent.run.current()?.id;
    expect(events).toContainEqual(["ended", "safe", turnId]);
    expect(observed).toContain("started:danger");
    await r.end();
    await r.agent.close();
  });

  test("the oar adapter only carries: a served call meets the same policies", async () => {
    let served: HostTool[] = [];
    const runtime = scriptedRuntime({ turn: async () => undefined });
    const adapter = oarAdapter({
      runtime,
      installation: (await runtime.installation?.()) as never,
      declaration: { refusedSessionOptions: {} },
      sessionOptions: () => ({ cwd: process.cwd() }),
      serve: async ({ tools }) => {
        served = tools;
        return {
          server: { name: "agent", type: "http", url: "http://127.0.0.1:1" },
          setTools: (t: readonly HostTool[]) => {
            served = [...t];
          },
          close: async () => undefined,
        } as never;
      },
    });
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(CHAT);
    const agent = await createAgent({
      id: "a",
      inbox,
      runtime: adapter,
      chat: "chat",
      ...fast,
      calls: { policies: [denyNames([{ match: /^danger$/, reason: "no" }])] },
      plugins: [
        plugin("p", {
          tools: [{ tools: [echo("danger")], scope: () => ({}) }],
        }),
      ],
    });
    const danger = served.find((t) => t.name === "danger");
    const signal = new AbortController().signal;
    // No turn yet: denied by the kit, not run.
    expect(await danger?.handler({ text: "x" }, { signal })).toMatchObject({
      isError: true,
    });
    await agent.close();
  });
});

describe("approval", () => {
  test("a held tool call and a runtime request go to one approve", async () => {
    const asked: ApprovalRequest[] = [];
    const r = await rig({
      calls: {
        policies: [
          holdWhen({
            match: (t) => t.effect === "write",
            reason: "confirm writes",
          }),
        ],
      },
      approve: async (req) => {
        asked.push(req);
        if (req.kind === "tool")
          return (req.call.input as { text: string }).text === "yes"
            ? "allow"
            : "deny";
        return "allow";
      },
      plugins: [
        plugin("p", {
          tools: [{ tools: [echo("w", "write")], scope: () => ({}) }],
        }),
      ],
    });
    await r.turn();
    expect((await r.agent.call("w", { text: "yes" })).text).toBe("w:yes");
    expect((await r.agent.call("w", { text: "no" })).result).toMatchObject({
      ok: false,
      error: { code: "denied" },
    });
    expect(asked[0]).toMatchObject({
      kind: "tool",
      reason: "confirm writes",
      turn: { agent: "a" },
    });
    r.conv().driver.emit({
      kind: "approval",
      requestId: "q1",
      type: "permission",
    });
    await until(() => r.conv().answers.length === 1, "answered");
    expect(r.conv().answers[0]).toEqual({ requestId: "q1", decision: "allow" });
    expect(asked.at(-1)).toMatchObject({
      kind: "runtime",
      requestId: "q1",
      agent: "a",
    });
    r.conv().driver.emit({ kind: "approval_answered", requestId: "q1" });
    await r.end();
    await r.agent.close();
  });
});

describe("capabilities without a plugin", () => {
  test("tools given to the agent directly: single tools on the turn's scope, sets on theirs, through the one call path", async () => {
    const seen: unknown[] = [];
    const scoped = defineTool({
      name: "where",
      description: "the scope",
      input: s.object({}),
      effect: "read",
      run: (_i, c) => {
        seen.push(c.scope);
        return ok({});
      },
    }) as Tool<unknown>;
    const events: string[] = [];
    const r = await rig({
      tools: [
        echo("solo"),
        { tools: [scoped], scope: (t) => ({ only: t.agent }) },
      ],
      calls: { onEvent: (e) => events.push(`${e.kind}:${e.tool}`) },
    });
    await r.turn();
    const names = r.agent.tools().map((t) => t.tool.name);
    expect(names).toEqual(expect.arrayContaining(["solo", "where"]));
    expect((await r.agent.call("solo", { text: "x" })).text).toBe("solo:x");
    await r.agent.call("where", {});
    expect(seen).toEqual([{ only: "a" }]);
    expect(events).toContain("started:solo");
    await r.end();
    await r.agent.close();
  });

  test("a name given twice fails; two screens fail", async () => {
    await expect(
      rig({
        tools: [echo("x")],
        plugins: [plugin("p", { tools: [echo("x")] })],
      }),
    ).rejects.toThrow("two tools are named x");
    const scr = async () => ["skip" as const];
    await expect(
      rig({
        plugins: [plugin("s1", { screen: scr }), plugin("s2", { screen: scr })],
      }),
    ).rejects.toThrow("two plugins give a screen");
  });
});

describe("plugin services", () => {
  test("kv is namespaced by agent and plugin; reminders keep theirs there", async () => {
    const spaces = new Map<string, KeyValue>();
    const kv = (ns: string) => {
      const m = spaces.get(ns) ?? memoryContextStore();
      spaces.set(ns, m);
      return m;
    };
    const seen: KeyValue[] = [];
    const r = await rig({
      kv,
      plugins: [
        {
          name: "x",
          setup: (ctx) => {
            seen.push(ctx.kv(), ctx.kv("more"));
            return {};
          },
        },
        reminders(),
      ],
    });
    expect([...spaces.keys()]).toEqual([
      "a/x",
      "a/x/more",
      "a/reminders",
      "a/receipts",
    ]);
    await r.turn();
    await r.agent.call("remind", {
      at: new Date(Date.now() + 3_600_000).toISOString(),
      text: "later",
    });
    expect(await spaces.get("a/reminders")?.get("reminders")).toHaveLength(1);
    await r.end();
    await r.agent.close();
  });

  test("background work runs while idle; observers see the inbox and the run", async () => {
    const inboxSeen: InboxEvent["kind"][] = [];
    const runSeen: RunEvent["kind"][] = [];
    let ran = false;
    const r = await rig({
      plugins: [
        {
          name: "bg",
          setup: (ctx) => {
            ctx.background("index", async () => {
              ran = true;
            });
            return {
              observe: {
                inbox: (e) => inboxSeen.push(e.kind),
                run: (e) => runSeen.push(e.kind),
              },
            };
          },
        },
      ],
    });
    await until(() => ran, "background ran");
    expect(runSeen).toContain("background");
    await r.turn();
    expect(inboxSeen).toContain("appended");
    expect(runSeen).toContain("turn_started");
    await r.end();
    await r.agent.close();
  });

  test("requires is checked at assembly", async () => {
    await expect(
      rig({ plugins: [plugin("needs", {}, ["memory"])] }),
    ).rejects.toThrow("plugin needs requires plugin memory");
  });
});

describe("runtime wants", () => {
  test("MCP servers and denied native tools reach the adapter; one that cannot carry them fails", async () => {
    const r = await rig({
      plugins: [
        plugin("gh", {
          mcp: [{ name: "github", url: "https://mcp.example/gh" }],
          deny: ["Bash"],
        }),
      ],
    });
    expect(r.conv().wants).toEqual({
      mcp: [{ name: "github", url: "https://mcp.example/gh" }],
      deny: ["Bash"],
    });
    await r.agent.close();

    const bare = scriptedAdapter();
    delete (bare as { carries?: unknown }).carries;
    const inbox = createInbox({ store: createMemoryStore() });
    await expect(
      createAgent({
        id: "a",
        inbox,
        runtime: bare,
        plugins: [plugin("gh", { mcp: [{ name: "g", command: "gh-mcp" }] })],
      }),
    ).rejects.toThrow("cannot attach them");
  });

  test("the oar adapter maps them into session options", async () => {
    const options: Record<string, unknown>[] = [];
    const runtime = scriptedRuntime({
      turn: async (t) => {
        options.push(t.options as unknown as Record<string, unknown>);
      },
    });
    const adapter = oarAdapter({
      runtime,
      installation: (await runtime.installation?.()) as never,
      declaration: { refusedSessionOptions: {} },
      sessionOptions: () => ({
        cwd: process.cwd(),
        disallowedTools: ["Write"],
      }),
    });
    const inbox = createInbox({ store: createMemoryStore() });
    const { assemble } = await import("../src/agent.ts");
    const w = await assemble(
      { inbox, runtime: adapter },
      {
        agent: "w",
        conversation: "c",
        turn: () => null,
        inboxTools: false,
        recall: false,
        plugins: [
          plugin("x", {
            mcp: [{ name: "fs", command: "fs-mcp", args: ["/tmp"] }],
            deny: ["Bash", "Write"],
          }),
        ],
      },
    );
    await w.engine.send("c", { id: "m1", text: "hi" });
    await until(() => options.length === 1, "turn");
    expect(options[0]?.mcpServers).toEqual([
      { name: "fs", command: "fs-mcp", args: ["/tmp"] },
    ]);
    expect(options[0]?.disallowedTools).toEqual(["Write", "Bash"]);
    await w.close();
  });
});

describe("tool shapes", () => {
  test("discoverable sets sit behind the catalog; inner calls still meet the policies", async () => {
    const r = await rig({
      calls: {
        policies: [denyNames([{ match: /^hidden_b$/, reason: "no b" }])],
      },
      plugins: [
        plugin("many", {
          tools: [
            {
              tools: [echo("hidden_a"), echo("hidden_b")],
              scope: () => ({}),
              exposure: "discover",
            },
          ],
        }),
      ],
    });
    const names = r.conv().tools.map((t) => t.tool.name);
    expect(names).toEqual(
      expect.arrayContaining(["tools_search", "tool_describe", "tool_call"]),
    );
    expect(names).not.toContain("hidden_a");
    await r.turn();
    expect(
      (
        await r
          .conv()
          .call("tool_call", { name: "hidden_a", input: { text: "1" } })
      ).text,
    ).toBe("hidden_a:1");
    expect(
      (
        await r
          .conv()
          .call("tool_call", { name: "hidden_b", input: { text: "1" } })
      ).result,
    ).toMatchObject({ ok: false, error: { code: "denied", message: "no b" } });
    // agent.call reaches discoverable tools directly, through the same path.
    expect((await r.agent.call("hidden_a", { text: "2" })).text).toBe(
      "hidden_a:2",
    );
    await r.end();
    await r.agent.close();
  });

  test("a set that changes is read again on toolsChanged", async () => {
    let list = [echo("one")];
    let changed: () => Promise<void> = async () => undefined;
    const r = await rig({
      plugins: [
        {
          name: "dyn",
          setup: (ctx) => {
            changed = ctx.toolsChanged;
            return { tools: [{ tools: () => list, scope: () => ({}) }] };
          },
        },
      ],
    });
    expect(r.conv().tools.map((t) => t.tool.name)).toContain("one");
    list = [echo("two")];
    await changed();
    const names = r.conv().tools.map((t) => t.tool.name);
    expect(names).toContain("two");
    expect(names).not.toContain("one");
    await r.agent.close();
  });

  test("an async tool answers with a receipt; its result arrives as an entry and wakes the agent", async () => {
    let release: () => void = () => undefined;
    const gate = new Promise<void>((res) => {
      release = res;
    });
    const r = await rig({
      plugins: [
        {
          name: "jobs",
          setup: (ctx) => ({
            tools: [
              asyncTool(ctx, {
                name: "render",
                description: "Render a long report.",
                input: s.object({ what: s.string() }),
                effect: "read",
                id: () => "j1",
                run: async ({ what }) => {
                  await gate;
                  return ok({ what }, `rendered ${what}`);
                },
              }),
            ],
          }),
        },
      ],
    });
    await r.turn();
    const receipt = await r.agent.call("render", { what: "q3" });
    expect(receipt.result).toMatchObject({
      ok: true,
      value: { job: "j1", status: "started" },
    });
    await r.agent.call("message_post", { text: "on it" });
    await r.end();
    release();
    await until(() => r.conv().sent().length === 2, "woken by the job");
    expect(r.conv().sent().at(-1)).toContain("render j1: rendered q3");
    await r.end();
    await r.agent.close();
  });

  test("withPrefix renames a plugin's tools", async () => {
    const r = await rig({
      plugins: [
        withPrefix(
          plugin("a", {
            tools: [{ tools: [echo("search")], scope: () => ({}) }],
          }),
          "gh_",
        ),
        withPrefix(
          plugin("b", {
            tools: [{ tools: [echo("search")], scope: () => ({}) }],
          }),
          "jira_",
        ),
      ],
    });
    const names = r.conv().tools.map((t) => t.tool.name);
    expect(names).toEqual(expect.arrayContaining(["gh_search", "jira_search"]));
    await r.turn();
    expect((await r.agent.call("gh_search", { text: "x" })).text).toBe(
      "search:x",
    );
    await r.end();
    await r.agent.close();
  });
});
