/** Tools behind the catalog, by domain: listed in the context, opened, and still held one by one. */
import { describe, expect, test } from "bun:test";
import { join } from "node:path";
import {
  createInbox,
  createMemoryStore,
  type Stream,
} from "@rien7/agent-inbox";
import { defineTool, holdWhen, ok, s, type Tool } from "@rien7/agent-tools";
import { mcpPlugin } from "../src/external.ts";
import {
  type AgentPlugin,
  askOf,
  createAgent,
  inboxApprove,
  type KitCalls,
  type ToolSet,
} from "../src/index.ts";
import { scriptedAdapter } from "../src/testing.ts";

const until = async (
  cond: () => boolean | Promise<boolean>,
  what: string,
  ms = 5_000,
) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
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
const tool = (name: string, effect: "read" | "write" = "read"): Tool<unknown> =>
  defineTool({
    name,
    description: `Does ${name}.`,
    input: s.object({}),
    effect,
    run: () => ok(`${name} ran`),
  }) as Tool<unknown>;
const set = (
  tools: ToolSet["tools"],
  extra: Partial<ToolSet> = {},
): ToolSet => ({ tools, scope: () => ({}), exposure: "discover", ...extra });
const plugin = (
  name: string,
  tools: ToolSet[],
  description?: string,
): AgentPlugin => ({
  name,
  ...(description ? { about: { description } } : {}),
  setup: () => ({ tools }),
});

async function rig(
  plugins: AgentPlugin[],
  options: Partial<Parameters<typeof createAgent>[0]> = {},
) {
  const inbox = options.inbox ?? createInbox({ store: createMemoryStore() });
  await inbox.saveStream(CHAT);
  const runtime = scriptedAdapter();
  const agent = await createAgent({
    id: "a",
    inbox,
    runtime,
    chat: "chat",
    plugins,
    wake: { quietMs: 5, maxWaitMs: 20 },
    run: { noticeMs: 5, tickMs: 0 },
    ...options,
  });
  await agent.start();
  const conv = () => {
    const c = runtime.conversations.get("agent:a");
    if (!c) throw new Error("not attached");
    return c;
  };
  const turn = async () => {
    await inbox.append(
      "chat",
      { author: "p", body: { text: "hi" } },
      { basis: null },
    );
    await until(() => agent.run.current()?.state === "active", "a turn");
  };
  const end = async () => {
    conv().driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => agent.run.current() === null, "idle");
  };
  const opening = () => JSON.stringify(conv().host.opens[0]?.opening);
  return { inbox, agent, conv, turn, end, opening };
}

describe("domains", () => {
  test("each plugin's discoverable tools are one, listed in the opening and opened whole", async () => {
    const r = await rig([
      plugin(
        "mail",
        [set([tool("mail_list")]), set([tool("mail_send", "write")])],
        "Mail of one account. With folders.",
      ),
      plugin("misc", [
        set([tool("x_one")], { domain: { name: "x", about: "All of x." } }),
        set([tool("carried")], { exposure: "always" }),
      ]),
    ]);
    await r.turn();
    expect(r.agent.domains()).toEqual([
      { name: "mail", about: "Mail of one account.", tools: 2 },
      { name: "x", about: "All of x.", tools: 1 },
    ]);
    expect(r.opening()).toContain("- mail (2 tools): Mail of one account.");
    expect(r.opening()).toContain("- x (1 tool): All of x.");
    expect(r.opening()).toContain("domain_open");
    const carried = r.conv().tools.map((t) => t.tool.name);
    expect(carried).toContain("domain_open");
    expect(carried).toContain("carried");
    expect(carried).not.toContain("mail_list");
    const { result } = await r.conv().call("domain_open", { name: "mail" });
    expect(result).toMatchObject({
      value: {
        tools: [
          { name: "mail_list", inputSchema: { type: "object" } },
          { name: "mail_send", inputSchema: { type: "object" } },
        ],
      },
    });
    expect((await r.conv().call("tool_call", { name: "mail_list" })).text).toBe(
      "mail_list ran",
    );
    await r.agent.close();
  });

  test("a tool is held, answered and granted by itself, whatever domain it is of", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    const approvals = inboxApprove({ inbox });
    const calls: KitCalls = {
      policies: [
        holdWhen({ match: (t) => t.effect === "write", reason: "it writes" }),
      ],
    };
    const r = await rig(
      [
        plugin("mail", [
          set([
            tool("mail_list"),
            tool("mail_send", "write"),
            tool("mail_drop", "write"),
          ]),
        ]),
      ],
      { inbox, approve: approvals.approve, calls },
    );
    await r.turn();
    const run = async (name: string) =>
      (await r.conv().call("tool_call", { name, input: {} })).result;
    expect(
      (await r.conv().call("domain_open", { name: "mail" })).result.ok,
    ).toBe(true);
    expect(await run("mail_list")).toMatchObject({ ok: true });
    expect(await run("mail_send")).toMatchObject({ error: { code: "held" } });
    const ask = (await inbox.history("chat", { after: 0, limit: 20 })).find(
      (e) => askOf(e),
    );
    expect(askOf(ask as never)?.tool).toBe("mail_send");
    await inbox.append(
      "chat",
      { author: "p", body: { text: "always" }, replyTo: ask?.seq as number },
      { basis: null },
    );
    await until(
      async () => (await approvals.grants("a")).length === 1,
      "the grant",
    );
    expect(await approvals.grants("a")).toMatchObject([
      { what: "tool:mail_send" },
    ]);
    expect(await run("mail_send")).toMatchObject({ ok: true });
    // The one next to it was not granted with it.
    expect(await run("mail_drop")).toMatchObject({ error: { code: "held" } });
    await r.agent.close();
    approvals.close();
  });

  test("tools that come and go reach a running session as a change of the list", async () => {
    let tools = [tool("m_a")];
    let changed: () => Promise<void> = async () => undefined;
    const r = await rig([
      {
        name: "m",
        setup: (ctx) => {
          changed = ctx.toolsChanged;
          return { tools: [set(() => tools)] };
        },
      },
    ]);
    await r.turn();
    await r.end();
    const before = r.conv().tools.map((t) => t.tool.name);
    tools = [tool("m_a"), tool("m_b")];
    await changed();
    expect(r.conv().tools.map((t) => t.tool.name)).toEqual(before);
    await r.turn();
    expect(r.conv().sent().at(-1)).toContain("+ - m (2 tools)");
    expect((await r.conv().call("tool_call", { name: "m_b" })).text).toBe(
      "m_b ran",
    );
    await r.end();
    // A domain with nothing in it is not listed.
    tools = [];
    await changed();
    expect(r.agent.domains()).toEqual([]);
    await r.agent.close();
  });

  test("a result too long to read, through tool_call: the host keeps it once, in the turn's scope, and the model reads where", async () => {
    const long = defineTool({
      name: "ledger_list",
      description: "Lists a lot.",
      input: s.object({}),
      effect: "read",
      run: () => ok("row\n".repeat(20_000)),
    }) as Tool<unknown>;
    const kept: { tool: string; chars: number; turn: string }[] = [];
    const cuts: unknown[] = [];
    const r = await rig([plugin("ledger", [set([long])])], {
      calls: {
        spill: ({ text, call, scope }) => {
          kept.push({ tool: call.tool, chars: text.length, turn: scope.turn });
          return `/work/results/${call.id}.txt`;
        },
        onEvent: (e) => {
          if (e.kind === "ended" && e.cut) cuts.push([e.tool, e.cut.chars]);
        },
      },
    });
    await r.turn();
    const { result, text } = await r.conv().call("tool_call", {
      name: "ledger_list",
    });
    expect(result.ok).toBe(true);
    expect(text.length).toBeLessThanOrEqual(24_000);
    expect(text.startsWith("row\nrow\n")).toBe(true);
    expect(text).toContain("the result is 80000 characters");
    expect(text).toMatch(/in \/work\/results\/.+\.txt: read the rest/);
    expect(kept).toEqual([
      {
        tool: "tool_call",
        chars: 80_000,
        turn: r.agent.run.current()?.id as string,
      },
    ]);
    expect(cuts).toEqual([["tool_call", 80_000]]);
    await r.agent.close();
  });

  test("the list is the host's to word or to leave out", async () => {
    const mail = () => plugin("mail", [set([tool("mail_list")])]);
    const worded = await rig([mail()], {
      calls: {
        catalog: {
          prefix: "k_",
          list: (all) => all.map((d) => `<${d.name}:${d.tools}>`).join(""),
        },
      },
    });
    await worded.turn();
    expect(worded.opening()).toContain("<mail:1>");
    expect(worded.conv().tools.map((t) => t.tool.name)).toContain(
      "k_domain_open",
    );
    await worded.agent.close();
    const silent = await rig([mail()], { calls: { catalog: { list: false } } });
    await silent.turn();
    expect(silent.opening()).not.toContain("mail");
    expect(silent.agent.domains()).toEqual([{ name: "mail", tools: 1 }]);
    await silent.agent.close();
  });

  test("a set's instructions are given with its domain, and are not in the opening", async () => {
    let how: string | undefined = "Ask for one page.";
    let refresh = async () => {};
    const r = await rig([
      {
        name: "mail",
        setup: (ctx) => {
          refresh = async () => ctx.toolsChanged();
          return {
            tools: [
              set([tool("mail_list")], { instructions: "List first. Always." }),
              set([tool("mail_send")], { instructions: () => how }),
              // Without tools: no domain comes of it.
              set([], { domain: { name: "none" }, instructions: "NONE" }),
              set([tool("carried")], {
                exposure: "always",
                instructions: "CARRIED",
              }),
            ],
          };
        },
      },
    ]);
    await r.turn();
    expect(r.opening()).toContain("- mail (2 tools): List first.");
    for (const no of ["Always.", "one page", "NONE", "CARRIED"])
      expect(r.opening()).not.toContain(no);
    const opened = async () =>
      (await r.conv().call("domain_open", { name: "mail" })).result;
    expect(await opened()).toMatchObject({
      value: { instructions: "List first. Always.\n\nAsk for one page." },
    });
    how = undefined;
    await refresh();
    expect(await opened()).toMatchObject({
      value: { instructions: "List first. Always." },
    });
    await r.agent.close();
  });

  test("an MCP server's instructions: in the opening when its tools are, else with its domain", async () => {
    const server = (name: string, instructions: string) => ({
      name,
      command: process.execPath,
      args: [join(import.meta.dir, "fixtures", "mcp-server.ts")],
      env: { INSTRUCTIONS: instructions },
    });
    const long = `Found first. ${"z".repeat(3_000)}`;
    const r = await rig([
      mcpPlugin(
        "two",
        [server("near", "NEAR HOW. MORE"), server("far", long)],
        { policy: { servers: { far: { exposure: "discover" } } } },
      ),
      // Its tools are all left out: there is no domain to say it with.
      mcpPlugin("bare", [server("b", "BARE HOW. MORE")], {
        policy: {
          allServers: { exposure: "discover", tools: { only: ["no-such"] } },
        },
      }),
    ]);
    await r.turn();
    expect(r.opening()).toContain("NEAR HOW. MORE");
    expect(r.opening()).toContain("BARE HOW. MORE");
    expect(r.opening()).not.toContain("zzz");
    expect(r.agent.domains()).toEqual([
      { name: "two/far", about: "Found first.", tools: 4 },
    ]);
    const { result } = await r.conv().call("domain_open", { name: "two/far" });
    const { instructions } = (result as { value: { instructions: string } })
      .value;
    expect(instructions).toStartWith("Found first. zzz");
    expect(instructions).toHaveLength(2_000);
    await r.agent.close();
  });

  test("a plugin's one MCP server is its domain; of several, each is one", async () => {
    const server = (name: string) => ({
      name,
      command: process.execPath,
      args: [join(import.meta.dir, "fixtures", "mcp-server.ts")],
    });
    const policy = { allServers: { exposure: "discover" as const } };
    const r = await rig([
      mcpPlugin("one", [server("fx")], { policy }),
      mcpPlugin("two", [server("l"), server("r")], { policy }),
    ]);
    expect(r.agent.domains().map((d) => [d.name, d.tools])).toEqual([
      ["one", 4],
      ["two/l", 4],
      ["two/r", 4],
    ]);
    await r.agent.close();
  });
});
