import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { HostTool } from "@botiverse/oar/mcp";
import { scriptedRuntime } from "@botiverse/oar/testing";
import { createContext, memoryContextStore } from "@rien7/agent-context";
import {
  createInbox,
  createMemoryStore,
  type Stream,
} from "@rien7/agent-inbox";
import {
  type AgentPlugin,
  assemble,
  createAgent,
  kvSkills,
  memoryKv,
} from "@rien7/agent-kit";
import { runtimeAdapterContract } from "@rien7/agent-kit/testkit";
import { defineTool, denyNames, ok, s, type Tool } from "@rien7/agent-tools";
import { limitTools } from "../src/context.ts";
import { oarAdapter } from "../src/index.ts";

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
const skill = (name: string, body = `How to ${name}.`) => ({
  name,
  description: `When asked to ${name}.`,
  body,
});
const echo = (name: string): Tool<unknown> =>
  defineTool({
    name,
    description: `${name} echoes`,
    input: s.object({ text: s.string() }),
    effect: "read",
    run: ({ text }) => ok({ text }, `${name}:${text}`),
  }) as Tool<unknown>;
const plugin = (
  name: string,
  parts: Awaited<ReturnType<AgentPlugin["setup"]>>,
): AgentPlugin => ({ name, setup: () => parts });

test("oar: a profile's meta.session is laid over the session options", async () => {
  const options: Record<string, unknown>[] = [];
  const runtime = scriptedRuntime({
    turn: async (t) => {
      options.push(t.options as unknown as Record<string, unknown>);
      t.say("ok");
    },
  });
  const adapter = oarAdapter({
    runtime,
    installation: (await runtime.installation?.()) as never,
    declaration: { refusedSessionOptions: {} },
    sessionOptions: (_c, meta) => ({
      cwd: process.cwd(),
      env: {
        BASE: "1",
        TASK: String((meta?.task as { id?: string })?.id ?? ""),
      },
    }),
  });
  const inbox = createInbox({ store: createMemoryStore() });
  await inbox.saveStream(CHAT);
  const lead = await createAgent({
    id: "lead",
    inbox,
    runtime: adapter,
    chat: "chat",
    ...fast,
  });
  const w = await assemble(
    { inbox, runtime: adapter },
    {
      agent: "w",
      conversation: "task:x",
      turn: () => null,
      meta: { session: { env: { OVER: "2" } }, task: { id: "x" } },
      inboxTools: false,
      recall: false,
    },
  );
  await w.engine.send("task:x", { id: "m1", text: "hi" });
  await until(() => options.length === 1, "turn");
  expect(options[0]?.env).toEqual({ OVER: "2" });
  await w.close();
  await lead.close();
});

test("with the oar adapter's skills root: written under the session's cwd, nothing in the opening", async () => {
  const cwd = await mkdtemp(join(tmpdir(), "cwd-"));
  const inputs: string[] = [];
  const runtime = scriptedRuntime({
    turn: async (t) => {
      inputs.push(t.input);
      t.say("ok");
    },
  });
  const writes: unknown[] = [];
  const store = kvSkills(memoryKv());
  await store.put(skill("db-skill"));
  const adapter = oarAdapter({
    runtime,
    installation: (await runtime.installation?.()) as never,
    declaration: { refusedSessionOptions: {} },
    sessionOptions: () => ({ cwd }),
    skills: { root: ".runtime/skills", onWrite: (_d, r) => writes.push(r) },
  });
  const inbox = createInbox({ store: createMemoryStore() });
  await inbox.saveStream(CHAT);
  const agent = await createAgent({
    id: "a",
    inbox,
    runtime: adapter,
    chat: "chat",
    skills: [
      {
        ...skill("inline-one"),
        frontmatter: "argument-hint: [x]\nallowed-tools: Bash(*)",
      },
      store,
    ],
    // No answer reminder: each message is one turn here.
    turnPolicies: [],
    ...fast,
  });
  await agent.start();
  await inbox.append(
    "chat",
    { author: "p", body: { text: "hi" } },
    { basis: null },
  );
  await until(() => inputs.length === 1, "turn");
  await until(() => agent.run.current() === null, "idle");
  const md = await readFile(
    join(cwd, ".runtime/skills/db-skill/SKILL.md"),
    "utf8",
  );
  expect(md).toContain("name: db-skill");
  const own = await readFile(
    join(cwd, ".runtime/skills/inline-one/SKILL.md"),
    "utf8",
  );
  // The runtime reads its own keys, but gets no tool allowed by a skill.
  expect(own).toContain("\nargument-hint: [x]\n");
  expect(own).not.toContain("allowed-tools");
  expect(agent.tools().map((t) => t.tool.name)).not.toContain("skill_read");
  expect(inputs[0]).not.toContain("inline-one");
  // An edit is written before the next turn.
  await store.put(skill("db-skill", "Changed."));
  await inbox.append(
    "chat",
    { author: "p", body: { text: "again" } },
    { basis: null },
  );
  await until(() => inputs.length === 2, "second turn");
  expect(
    await readFile(join(cwd, ".runtime/skills/db-skill/SKILL.md"), "utf8"),
  ).toContain("Changed.");
  expect(writes.length).toBeGreaterThanOrEqual(2);
  await agent.close();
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

test("oar: with an approve, sessions open with host approvals and questions unless refused", async () => {
  const seen: Record<string, unknown>[] = [];
  const runtime = scriptedRuntime({
    turn: async (t) => {
      seen.push(t.options as unknown as Record<string, unknown>);
    },
  });
  // Its own refusals (approvals, questions) out of the way: the declaration given is all it refuses.
  const open = { ...runtime, refusedSessionOptions: {} };
  const make = async (refused: Record<string, string>) => {
    const adapter = oarAdapter({
      runtime: open,
      installation: (await runtime.installation?.()) as never,
      declaration: { refusedSessionOptions: refused },
      sessionOptions: () => ({ cwd: process.cwd() }),
    });
    const inbox = createInbox({ store: createMemoryStore() });
    return assemble(
      { inbox, runtime: adapter, approve: async () => "deny" },
      {
        agent: "w",
        conversation: `c${seen.length}`,
        turn: () => null,
        inboxTools: false,
        recall: false,
      },
    );
  };
  const a = await make({});
  await a.engine.send("c0", { id: "m1", text: "hi" });
  await until(() => seen.length === 1, "turn");
  expect(seen[0]).toMatchObject({ approvals: "host", userQuestions: "host" });
  await a.close();
  const b = await make({ userQuestions: "no" });
  await b.engine.send("c1", { id: "m2", text: "hi" });
  await until(() => seen.length === 2, "turn 2");
  expect(seen[1]?.approvals).toBe("host");
  expect(seen[1]?.userQuestions).toBeUndefined();
  await b.close();
});

test("oar: a recycle opens one session: closing the old one is not the runtime exiting", async () => {
  const opened: string[] = [];
  const scripted = scriptedRuntime({ turn: (t) => t.say("ok") });
  const runtime: typeof scripted = {
    ...scripted,
    session: async (...of) => {
      const session = await scripted.session(...of);
      opened.push(session.id);
      return session;
    },
  };
  const inbox = createInbox({ store: createMemoryStore() });
  await inbox.saveStream(CHAT);
  const agent = await createAgent({
    id: "a",
    inbox,
    runtime: oarAdapter({
      runtime,
      installation: (await runtime.installation?.()) as never,
      declaration: { refusedSessionOptions: {} },
      sessionOptions: () => ({ cwd: process.cwd() }),
    }),
    chat: "chat",
    turnPolicies: [],
    ...fast,
  });
  let ended = 0;
  agent.run.on((e) => {
    if (e.kind === "turn_ended") ended++;
  });
  await agent.start();
  const turn = async (n: number) => {
    await inbox.append(
      "chat",
      { author: "p", body: { text: `m${n}` } },
      { basis: null },
    );
    await until(() => ended === n, `turn ${n}`);
    await until(() => agent.run.current() === null, "idle");
  };
  await turn(1);
  await agent.engine.recycle(agent.conversation, "switch");
  await turn(2);
  expect(opened).toHaveLength(2);
  expect(await agent.engine.session(agent.conversation)).toBe(opened[1] ?? "");
  await agent.close();
});

// One that takes a new opening as a session resumes, and one that needs a new session for it.
describe.each([
  ["resumes with a new opening", "immediate"],
  ["opens a session for a new opening", undefined],
] as const)("oar adapter contract: a runtime that %s", (_, provided) => {
  runtimeAdapterContract(
    (name, fn) => test(name, fn),
    async () => {
      const scripted = scriptedRuntime({
        turn: async (t) => {
          if (t.input.includes("wait"))
            await new Promise<void>((r) =>
              t.signal.addEventListener("abort", () => r()),
            );
          else t.say("ok");
        },
      });
      const runtime = provided
        ? {
            ...scripted,
            resumedSessionOptions: {
              systemPrompt: { provided, omitted: "saved" as const },
              appendSystemPrompt: { provided, omitted: "saved" as const },
            },
          }
        : scripted;
      let served: HostTool[] = [];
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
      return {
        adapter,
        // As the runtime's model does: through the MCP server's handler.
        async callTool(_conversation, name, input) {
          const tool = served.find((t) => t.name === name);
          if (!tool) throw new Error(`no tool ${name}`);
          const r = await tool.handler(input, {
            signal: new AbortController().signal,
          });
          if (typeof r === "string") return { text: r, isError: false };
          return {
            text: r.content
              .map((c) => (c.type === "text" ? c.text : ""))
              .join(""),
            isError: r.isError === true,
          };
        },
      };
    },
  );
});

test("oar: the same tools again are not sent again; a served call takes the newest binding", async () => {
  const sets: (readonly HostTool[])[] = [];
  const runtime = scriptedRuntime({ turn: async () => undefined });
  const adapter = oarAdapter({
    runtime,
    installation: (await runtime.installation?.()) as never,
    declaration: { refusedSessionOptions: {} },
    sessionOptions: () => ({ cwd: process.cwd() }),
    serve: async ({ tools }) => {
      sets.push(tools);
      return {
        server: { name: "agent", type: "http", url: "http://127.0.0.1:1" },
        setTools: (t: readonly HostTool[]) => {
          sets.push(t);
        },
        close: async () => undefined,
      } as never;
    },
  });
  const attached = await adapter.attach("c");
  const bound = (tool: Tool<unknown>, by: string) => ({
    tool,
    call: async () => ({ result: ok(by), text: by }) as never,
  });
  const signal = new AbortController().signal;
  await attached.setTools([bound(echo("a"), "first")]);
  await attached.setTools([bound(echo("a"), "second")]);
  expect(sets).toHaveLength(1);
  // The runtime still holds the first set's handler: it runs the newest binding.
  expect(await sets[0]?.[0]?.handler({}, { signal })).toBe("second");
  await attached.setTools([bound(echo("a"), "x"), bound(echo("b"), "y")]);
  expect(sets.map((t) => t.map((x) => x.name))).toEqual([["a"], ["a", "b"]]);
  await attached.close();
});

test("oar: what the runtime refuses the adapter does not carry", async () => {
  const runtime = scriptedRuntime({ turn: async () => undefined });
  const make = (refused: Record<string, unknown>) =>
    oarAdapter({
      runtime,
      installation: {} as never,
      declaration: { refusedSessionOptions: refused as never },
      sessionOptions: () => ({ cwd: process.cwd() }),
    }).carries;
  expect(make({})).toEqual({ mcp: true, deny: true });
  expect(make({ mcpServers: { reason: "x" } })).toEqual({ deny: true });
  expect(make({ disallowedTools: { reason: "x" } })).toEqual({ mcp: true });
});

test("oar: a run's limit on the runtime's own tools goes with every session, opened or resumed; who takes no limit does not carry it", async () => {
  const options: Record<string, unknown>[] = [];
  const scripted = scriptedRuntime({
    turn: async (t) => {
      options.push(t.options as unknown as Record<string, unknown>);
      t.say("ok");
    },
  });
  const runtime = { ...scripted, id: "claude" } as typeof scripted;
  const make = async (of: typeof scripted, refused = {}) =>
    oarAdapter({
      runtime: of,
      installation: (await scripted.installation?.()) as never,
      declaration: { refusedSessionOptions: refused },
      sessionOptions: () => ({ cwd: process.cwd(), launchArgs: ["--x"] }),
    });
  const adapter = await make(runtime);
  expect(adapter.carries?.tools).toBe(true);
  expect((await make(scripted)).carries).not.toHaveProperty("tools");
  expect(
    (await make(runtime, { launchArgs: { reason: "x" } })).carries,
  ).not.toHaveProperty("tools");

  const store = memoryContextStore();
  const send = async (id: string, tools?: "none" | readonly string[]) => {
    const attached = await adapter.attach("c", undefined, {
      mcp: [],
      deny: [],
      ...(tools ? { tools } : {}),
    });
    const engine = createContext({ host: attached.host, store, sources: [] });
    // As the kit has it: closing ends the session of this engine.
    attached.driver(engine);
    const n = options.length;
    await engine.send("c", { id, text: "hi" });
    await until(() => options.length > n, "turn");
    await attached.close();
    return options.at(-1);
  };
  expect(await send("m1", "none")).toMatchObject({
    launchArgs: ["--x", "--tools="],
    userConfiguration: "exclude",
  });
  // The same conversation, taken up again.
  expect(await send("m2", ["Read", "Grep"])).toMatchObject({
    launchArgs: ["--x", "--tools=Read,Grep"],
    resume: expect.any(String),
  });
  const free = await send("m3");
  expect(free?.launchArgs).toEqual(["--x"]);
  expect(free).not.toHaveProperty("userConfiguration");
});

test("oar: limitTools leaves a flag of the host's own, and what it says of the user's configuration", () => {
  const claude = { id: "claude" };
  const none = { refusedSessionOptions: {} };
  expect(
    limitTools(claude, none, "none", {
      launchArgs: ["--tools=Read"],
      userConfiguration: "include",
    }),
  ).toEqual({});
  expect(limitTools({ id: "other" }, none, "none")).toBeNull();
});
