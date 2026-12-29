import { describe, expect, test } from "bun:test";
import {
  createInbox,
  createMemoryStore,
  type Stream,
} from "@rien7/agent-inbox";
import {
  type ContentLevel,
  createTelemetry,
  kvBlobs,
  memorySink,
  type SpanNode,
  type TraceStore,
} from "@rien7/agent-telemetry";
import { defineTool, holdWhen, ok, s } from "@rien7/agent-tools";
import { type AgentPlugin, createAgent, memoryKv } from "../src/index.ts";
import { crew } from "../src/plugins/crew.ts";
import { hostsName } from "../src/telemetry.ts";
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
const chat: Stream = {
  id: "chat",
  kind: "chat",
  members: [
    { id: "p", kind: "person" },
    { id: "a", kind: "agent" },
  ],
  bindings: [],
};

const save = defineTool({
  name: "save",
  description: "Save a note.",
  input: s.object({
    key: s.string(),
    text: s.string(),
    token: s.string().secret().optional(),
  }),
  effect: "write",
  observe: (input: { key: string }, r) =>
    r.ok ? { key: input.key } : undefined,
  run: ({ key, text }) => ok({ key }, `saved ${key}: ${text}`),
});

/** A plugin with a tool, a point in the turn, and idle work with a span. */
const notes: AgentPlugin = {
  name: "notes",
  setup: (ctx) => ({
    tools: [{ tools: [save], scope: () => ({}) }],
    sources: [
      {
        id: "notes",
        blocks: async (scope) =>
          scope.opening
            ? []
            : [
                {
                  id: "notes.today",
                  source: "notes",
                  delivery: "turn" as const,
                  text: "two notes",
                },
              ],
      },
    ],
    observe: {
      run: (e) => {
        if (e.kind === "turn_started") ctx.telemetry.point("seen", { n: 1 });
        if (e.kind === "turn_ended")
          ctx.background("tidy", async () => {
            const sp = ctx.telemetry.span("tidy", "pass", { items: 2 });
            sp.point("step", { i: 0 });
            sp.end({ attrs: { done: true } });
          });
      },
    },
  }),
};

async function rig(content: ContentLevel = "none") {
  const inbox = createInbox({ store: createMemoryStore() });
  await inbox.saveStream(chat);
  const sink = memorySink();
  const blobKv = memoryKv();
  const blobs = kvBlobs(blobKv);
  const telemetry = createTelemetry({ sinks: [sink], content, blobs });
  const runtime = scriptedAdapter();
  const agent = await createAgent({
    id: "a",
    inbox,
    runtime,
    chat: "chat",
    telemetry,
    plugins: [notes],
    turnPolicies: [],
    ...fast,
  });
  await agent.start();
  const conv = () => runtime.conversations.get("agent:a");
  /** One turn: a model call, a runtime tool, a kit tool, words, the end. */
  const turn = async (text = "hi") => {
    await inbox.append(
      "chat",
      { author: "p", body: { text } },
      { basis: null },
    );
    await until(() => agent.run.current()?.state === "active", "turn");
    const c = conv();
    if (!c) throw new Error("no conversation");
    const session = c.host.opens.at(-1)?.session as string;
    const sinkOf = c.host.sink(session);
    c.driver.emit({
      kind: "model",
      model: "m-1",
      provider: "p",
      tokens: { input: 100, output: 7, cacheRead: 80, cost: 0.5 },
      startedAt: modelStarted,
      ms: 12,
      stop: "toolUse",
      output: "calling Read",
    });
    sinkOf.record({
      kind: "text",
      at: new Date().toISOString(),
      text: "let me look",
    });
    sinkOf.record({
      kind: "tool_started",
      at: new Date().toISOString(),
      callId: "r1",
      tool: "Read",
      input: JSON.stringify({ file_path: "/tmp/x" }),
    });
    sinkOf.record({
      kind: "tool_ended",
      at: new Date().toISOString(),
      callId: "r1",
      failed: true,
    });
    const saved = await agent.call("save", {
      key: "k1",
      text: "body",
      token: "sekret",
    });
    await agent.call("save", { key: 5 });
    sinkOf.record({ kind: "text", at: new Date().toISOString(), text: "done" });
    c.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => agent.run.current() === null, "idle");
    return saved;
  };
  return { inbox, sink, blobs, telemetry, runtime, agent, turn, conv };
}

/** When the scripted model call began, as the runtime says. */
const modelStarted = Date.parse("2026-01-01T00:00:00.000Z");

const settle = async (sink: TraceStore, t: { flush(): Promise<void> }) => {
  await new Promise((r) => setTimeout(r, 30));
  await t.flush();
  await sink.flush();
};

const turnTree = async (sink: TraceStore) => {
  const [summary] = (await sink.traces()).filter((x) => x.type === "turn");
  if (!summary) throw new Error("no turn trace");
  const tree = await sink.tree(summary.trace);
  const root = tree.roots[0] as SpanNode;
  return { summary, tree, root };
};

const pointsOf = (n: SpanNode, type: string) =>
  n.points.filter((p) => p.type === type);

describe("kit telemetry", () => {
  test("a turn is one trace: its context, model call, tool calls, words and the decision after it", async () => {
    const r = await rig();
    await r.turn();
    await settle(r.sink, r.telemetry);
    const { summary, root } = await turnTree(r.sink);
    expect(summary).toMatchObject({ agent: "a", type: "turn", status: "ok" });
    expect(root.attrs).toMatchObject({
      conversation: "agent:a",
      reason: "person",
      attempt: 1,
      focus: ["chat"],
      outcome: "completed",
      next: "none",
      posted: [],
    });
    expect(root.attrs.read).toEqual([{ stream: "chat", from: 1, to: 1 }]);

    const sent = pointsOf(root, "context.sent")[0];
    expect(sent?.attrs).toMatchObject({ replayed: false, opening: false });
    expect(sent?.attrs.placed).toEqual([
      expect.objectContaining({
        id: "notes.today",
        source: "notes",
        level: "full",
        delivery: "turn",
      }),
    ]);
    expect(sent?.attrs).not.toHaveProperty("text");
    expect(pointsOf(root, "context.opened")[0]?.attrs).toMatchObject({
      reason: "new",
      warm: false,
    });
    expect(pointsOf(root, "context.decided")[0]?.attrs).toMatchObject({
      event: "turn_end",
      action: "none",
      outcome: "none",
    });
    expect(pointsOf(root, "notes.seen")[0]?.attrs).toEqual({ n: 1 });
    expect(pointsOf(root, "text").map((p) => p.attrs)).toEqual([
      { chars: 11 },
      { chars: 4 },
    ]);

    const kids = root.children;
    const model = kids.find((k) => k.type === "model");
    expect(model).toMatchObject({
      name: "m-1",
      status: "ok",
      start: "2026-01-01T00:00:00.000Z",
      end: "2026-01-01T00:00:00.012Z",
    });
    expect(model?.attrs).toMatchObject({
      provider: "p",
      stop: "toolUse",
      "tokens.input": 100,
      cost: 0.5,
      "tokens.output": 7,
      "tokens.cacheRead": 80,
      chars: 12,
    });
    expect(model?.attrs).not.toHaveProperty("output");

    const read = kids.find((k) => k.name === "Read");
    expect(read).toMatchObject({ type: "tool", status: "error" });
    expect(read?.attrs).toMatchObject({
      origin: "runtime",
      call: "r1",
      failed: true,
    });
    expect(read?.attrs).not.toHaveProperty("input");

    const saves = kids.filter((k) => k.name === "save");
    expect(saves.length).toBe(2);
    expect(saves[0]?.attrs).toMatchObject({
      origin: "kit",
      effect: "write",
      from: "notes",
      exposure: "always",
      outcome: "ok",
      "facts.key": "k1",
      maxChars: 24_000,
    });
    expect(saves[0]?.attrs).not.toHaveProperty("input");
    expect(saves[0]?.attrs).not.toHaveProperty("summary");
    expect(saves[0]?.attrs.inputHash).toEqual(expect.any(String));
    expect(saves[1]).toMatchObject({ status: "error", error: "invalid_input" });
    expect(saves[1]?.attrs).toMatchObject({
      retry: "fix_input",
      issues: ["key", "text"],
    });

    // The tools the session carries, on their own.
    const surface = (await r.sink.traces()).find((x) => x.type === "tools");
    expect(surface).toBeDefined();
    const [tools] = (await r.sink.tree(surface?.trace as string)).points;
    const listed = tools?.attrs.tools as { name: string; from: string }[];
    expect(listed.find((t) => t.name === "save")).toMatchObject({
      from: "notes",
    });
    expect(listed.find((t) => t.name === "message_post")).toMatchObject({
      from: "inbox",
    });

    // Idle work after the turn is its own trace, with the plugin's span in it.
    const bg = (await r.sink.traces()).find((x) => x.type === "background");
    expect(bg).toMatchObject({ name: "notes:tidy", status: "ok" });
    const bgTree = await r.sink.tree(bg?.trace as string);
    const tidy = bgTree.roots[0]?.children[0];
    expect(tidy).toMatchObject({
      type: "notes.tidy",
      name: "pass",
      attrs: { items: 2, done: true },
    });
    expect(tidy?.points.map((p) => p.type)).toEqual(["notes.step"]);
    await r.agent.close();
  });

  test("a kit tool the runtime told of first, by the same call id, is one span", async () => {
    const r = await rig();
    await r.inbox.append(
      "chat",
      { author: "p", body: { text: "x" } },
      { basis: null },
    );
    await until(() => r.agent.run.current()?.state === "active", "turn");
    const c = r.conv();
    const sinkOf = c?.host.sink(c.host.opens.at(-1)?.session as string);
    const at = () => new Date().toISOString();
    sinkOf?.record({
      kind: "tool_started",
      at: at(),
      callId: "same",
      tool: "save",
    });
    await new Promise((res) => setTimeout(res, 10));
    const bound = c?.tools.find((b) => b.tool.name === "save");
    await bound?.call({ key: "k9", text: "t" }, { callId: "same" });
    sinkOf?.record({
      kind: "tool_ended",
      at: at(),
      callId: "same",
      failed: false,
    });
    c?.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => r.agent.run.current() === null, "idle");
    await settle(r.sink, r.telemetry);
    const { root } = await turnTree(r.sink);
    const spans = root.children.filter((k) => k.type === "tool");
    expect(spans.length).toBe(1);
    expect(spans[0]?.attrs).toMatchObject({
      call: "same",
      origin: "kit",
      from: "notes",
      outcome: "ok",
      "facts.key": "k9",
    });
    await r.agent.close();
  });

  test("masked keeps masked inputs and summaries; secrets stay masked", async () => {
    const r = await rig("masked");
    await r.turn();
    await settle(r.sink, r.telemetry);
    const { root } = await turnTree(r.sink);
    const save1 = root.children.find((k) => k.name === "save");
    expect(save1?.attrs.input).toEqual({
      key: "k1",
      text: "body",
      token: "•••",
    });
    expect(save1?.attrs.summary).toBe("saved k1: body");
    const read = root.children.find((k) => k.name === "Read");
    expect(read?.attrs.input).toBe('{"file_path":"/tmp/x"}');
    expect(pointsOf(root, "context.sent")[0]?.attrs).not.toHaveProperty("text");
    await r.agent.close();
  });

  test("full keeps texts as blobs: what was sent, each block, results, model output, words", async () => {
    const r = await rig("full");
    await r.turn("hello there");
    await settle(r.sink, r.telemetry);
    const { root } = await turnTree(r.sink);
    const blob = async (v: unknown) =>
      r.blobs.get((v as { blob: string }).blob);
    const sent = pointsOf(root, "context.sent")[0];
    expect(await blob(sent?.attrs.text)).toContain("hello there");
    const [placed] = sent?.attrs.placed as { blob?: unknown }[];
    expect(await blob(placed?.blob)).toBe("two notes");
    const save1 = root.children.find((k) => k.name === "save");
    expect(await blob(save1?.attrs.output)).toBe("saved k1: body");
    const model = root.children.find((k) => k.type === "model");
    expect(await blob(model?.attrs.output)).toBe("calling Read");
    expect(await blob(pointsOf(root, "text")[0]?.attrs.text)).toBe(
      "let me look",
    );
    await r.agent.close();
  });

  test("a resend is another span in the same trace; a held call names its policy", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(chat);
    const sink = memorySink();
    const telemetry = createTelemetry({ sinks: [sink] });
    const runtime = scriptedAdapter();
    const agent = await createAgent({
      id: "a",
      inbox,
      runtime,
      chat: "chat",
      telemetry,
      plugins: [notes],
      toolPolicies: [
        holdWhen({ match: (t) => t.name === "save", reason: "confirm" }),
      ],
      turnPolicies: [
        (end) => (end.turn.attempt === 1 ? { resend: true } : null),
      ],
      ...fast,
    });
    await agent.start();
    await inbox.append(
      "chat",
      { author: "p", body: { text: "go" } },
      { basis: null },
    );
    await until(() => agent.run.current()?.state === "active", "turn");
    await agent.call("save", { key: "k", text: "t" });
    const c = runtime.conversations.get("agent:a");
    c?.driver.emit({
      kind: "turn_ended",
      outcome: "failed",
      failure: "rate_limited",
    });
    await until(
      () =>
        agent.run.current()?.attempt === 2 &&
        agent.run.current()?.state === "active",
      "resend",
    );
    c?.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => agent.run.current() === null, "idle");
    await settle(sink, telemetry);
    const turns = (await sink.traces()).filter((x) => x.type === "turn");
    expect(turns.length).toBe(1);
    const tree = await sink.tree(turns[0]?.trace as string);
    expect(tree.roots.map((n) => [n.attrs.attempt, n.status])).toEqual([
      [1, "error"],
      [2, "ok"],
    ]);
    expect(tree.roots[0]?.error).toBe("rate_limited");
    const first = tree.roots[0] as SpanNode;
    expect(tree.roots[1]?.links).toEqual([
      { trace: first.trace, span: first.span },
    ]);
    const held = tree.roots[0]?.children.find((k) => k.name === "save");
    expect(held?.attrs).toMatchObject({ outcome: "held", policy: "hold-when" });
    expect(
      pointsOf(tree.roots[1] as SpanNode, "context.sent")[0]?.attrs,
    ).toMatchObject({ replayed: true });
    await agent.close();
  });

  test("a crew's workers record into the same telemetry, and the lead says where to find them", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream({
      ...chat,
      members: [
        { id: "p", kind: "person" },
        { id: "lead", kind: "agent" },
      ],
    });
    const sink = memorySink();
    const telemetry = createTelemetry({ sinks: [sink] });
    const runtime = scriptedAdapter();
    const lead = await createAgent({
      id: "lead",
      inbox,
      runtime,
      chat: "chat",
      store: memoryKv(),
      telemetry,
      plugins: [
        crew({
          run: { wake: { quietMs: 5, maxWaitMs: 20 }, noticeMs: 5, tickMs: 0 },
        }),
      ],
      ...fast,
    });
    await lead.start();
    await inbox.append(
      "chat",
      { author: "p", body: { text: "go" } },
      { basis: null },
    );
    await until(() => lead.run.current()?.state === "active", "lead turn");
    const started = await lead.call("task_start", {
      title: "t",
      brief: "do it",
    });
    const task = (started.result as { value: { id: string } }).value.id;
    const w = () => runtime.conversations.get(`task:${task}`);
    await until(() => (w()?.sent().length ?? 0) === 1, "worker turn");
    await settle(sink, telemetry);
    const all = await sink.traces();
    const workerTurn = all.find((x) => x.type === "turn" && x.agent !== "lead");
    expect(workerTurn).toBeDefined();
    const leadTree = await sink.tree(
      all.find((x) => x.type === "turn" && x.agent === "lead")?.trace as string,
    );
    const point = leadTree.roots[0]?.points.find(
      (p) => p.type === "crew.worker",
    );
    expect(point?.attrs).toMatchObject({
      task,
      worker: workerTurn?.agent,
      conversation: `task:${task}`,
      state: "started",
    });
    const wt = await sink.tree(workerTurn?.trace as string);
    expect(wt.roots[0]?.attrs.conversation).toBe(`task:${task}`);
    await lead.close();
  });

  test("without telemetry nothing is recorded and plugins' calls do nothing", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(chat);
    const runtime = scriptedAdapter();
    let seen: unknown;
    const agent = await createAgent({
      id: "a",
      inbox,
      runtime,
      chat: "chat",
      plugins: [
        {
          name: "p",
          setup: (ctx) => {
            seen = ctx.telemetry.content;
            ctx.telemetry.point("x");
            ctx.telemetry.span("y", "z").end();
            return {};
          },
        },
      ],
      ...fast,
    });
    expect(seen).toBe("none");
    await agent.close();
  });

  test("closing an agent stores or sends what it recorded", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(chat);
    let flushed = 0;
    const telemetry = createTelemetry({
      sinks: [
        {
          write: () => undefined,
          flush: async () => {
            flushed++;
          },
        },
      ],
    });
    const agent = await createAgent({
      id: "a",
      inbox,
      runtime: scriptedAdapter(),
      chat: "chat",
      telemetry,
      ...fast,
    });
    await agent.start();
    expect(flushed).toBe(0);
    await agent.close();
    expect(flushed).toBe(1);
  });

  test("sub-agents are spans in the call that started them, with their calls, words and usage; each usage report is a point", async () => {
    const r = await rig();
    await r.inbox.append(
      "chat",
      { author: "p", body: { text: "x" } },
      { basis: null },
    );
    await until(() => r.agent.run.current()?.state === "active", "turn");
    const c = r.conv();
    if (!c) throw new Error("no conversation");
    const session = c.host.opens.at(-1)?.session as string;
    const rec = c.host.sink(session);
    const now = Date.now();
    const iso = (ms: number) => new Date(ms).toISOString();
    const sub = (
      agent: string,
      event: Record<string, unknown>,
      via: { call?: string; parent?: string } = {},
    ) => c.driver.emit({ kind: "subagent", agent, ...via, event } as never);
    // A sub-agent in the same session, started by the runtime's own call.
    rec.record({
      kind: "tool_started",
      at: iso(now),
      callId: "call-1",
      tool: "Agent",
    });
    sub(
      "call-1",
      {
        kind: "started",
        at: now + 1,
        type: "general-purpose",
        title: "look around",
      },
      { call: "call-1" },
    );
    sub("call-1", { kind: "model", at: now + 2, model: "m-small" });
    sub("call-1", {
      kind: "tool_started",
      at: now + 3,
      callId: "b1",
      tool: "Bash",
      input: "ls",
    });
    sub("call-1", {
      kind: "tool_ended",
      at: now + 4,
      callId: "b1",
      failed: true,
    });
    sub("call-1", { kind: "text", at: now + 5, text: "found" });
    sub(
      "call-1",
      { kind: "ended", at: now + 6, status: "completed", summary: "two" },
      { call: "call-1" },
    );
    rec.record({
      kind: "tool_ended",
      at: iso(now + 7),
      callId: "call-1",
      failed: false,
    });
    // A sub-agent that is a session of its own: its usage goes in its span.
    sub(
      "c1",
      { kind: "started", at: now + 8, type: "subAgent" },
      { call: "item-7" },
    );
    c.driver.emit({
      kind: "usage",
      session: "c1",
      tokens: { input: 50, output: 1 },
    });
    sub("c1", { kind: "turn_ended", at: now + 9, outcome: "completed" });
    // One no task started ends with the turn.
    sub("z", { kind: "text", at: now + 10, text: "hm" });
    // The root's report: what no agent's own count covers comes with it.
    c.driver.emit({
      kind: "usage",
      session,
      tokens: { input: 300, output: 9 },
      own: { input: 200, output: 7 },
    });
    c.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => r.agent.run.current() === null, "idle");
    await settle(r.sink, r.telemetry);
    const { root } = await turnTree(r.sink);

    const agentCall = root.children.find((k) => k.name === "Agent");
    const claude = agentCall?.children[0];
    expect(claude).toMatchObject({
      type: "agent",
      name: "general-purpose",
      status: "ok",
      start: iso(now + 1),
      end: iso(now + 6),
    });
    expect(claude?.attrs).toMatchObject({
      subagent: "call-1",
      call: "call-1",
      type: "general-purpose",
      model: "m-small",
      state: "completed",
    });
    // Content stays out at `none`.
    expect(claude?.attrs).not.toHaveProperty("title");
    expect(claude?.attrs).not.toHaveProperty("summary");
    expect(claude?.children[0]).toMatchObject({
      type: "tool",
      name: "Bash",
      status: "error",
      attrs: { origin: "runtime", subagent: "call-1", failed: true },
    });
    expect(pointsOf(claude as SpanNode, "text").map((p) => p.attrs)).toEqual([
      { chars: 5 },
    ]);

    const codex = root.children.find((k) => k.attrs.subagent === "c1");
    expect(codex).toMatchObject({ type: "agent", name: "subAgent" });
    expect(codex?.end).toBeUndefined();
    expect(pointsOf(codex as SpanNode, "usage")[0]?.attrs).toEqual({
      session: "c1",
      "tokens.input": 50,
      "tokens.output": 1,
    });
    expect(pointsOf(codex as SpanNode, "turn_ended")[0]?.attrs).toEqual({
      outcome: "completed",
    });

    const loose = root.children.find((k) => k.attrs.subagent === "z");
    expect(loose).toMatchObject({
      type: "agent",
      name: "agent",
      status: "aborted",
    });
    expect(pointsOf(loose as SpanNode, "text")).toHaveLength(1);

    expect(pointsOf(root, "usage").map((p) => p.attrs)).toEqual([
      {
        session,
        "tokens.input": 300,
        "tokens.output": 9,
        "unattributed.input": 100,
        "unattributed.output": 2,
      },
    ]);
    await r.agent.close();
  });

  test("a kit tool nests in a runtime call only under the runtime's prefix for its name", () => {
    expect(hostsName("mcp__kit__save", "save")).toBe(true);
    expect(hostsName("kit-save", "save")).toBe(true);
    expect(hostsName("kit.save", "save")).toBe(true);
    expect(hostsName("autosave", "save")).toBe(false);
    expect(hostsName("save", "save")).toBe(false);
    expect(hostsName("Save", "save")).toBe(false);
  });
});

test("closing an agent in a turn ends what is open; what the runtime was given goes scrubbed", async () => {
  const r = await rig("masked");
  await r.inbox.append(
    "chat",
    { author: "p", body: { text: "hi" } },
    { basis: null },
  );
  await until(() => r.agent.run.current()?.state === "active", "turn");
  const c = r.conv();
  const key = `sk-${"aB3".repeat(8)}`;
  c?.host.sink(c.host.opens.at(-1)?.session as string).record({
    kind: "tool_started",
    at: new Date().toISOString(),
    callId: "r9",
    tool: "Bash",
    input: `curl -H 'x-key: ${key}'`,
  });
  await r.agent.close();
  await settle(r.sink, r.telemetry);
  const { root } = await turnTree(r.sink);
  expect(root).toMatchObject({ status: "aborted", attrs: { closed: true } });
  expect(root).not.toHaveProperty("abandoned");
  const cut = root.children.find((k) => k.name === "Bash");
  expect(cut).toMatchObject({ status: "aborted", attrs: { closed: true } });
  expect(cut?.attrs.input).toBe("curl -H 'x-key: •••'");
});
