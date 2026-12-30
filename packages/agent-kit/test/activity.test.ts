import { describe, expect, test } from "bun:test";
import {
  createInbox,
  createMemoryStore,
  type Stream,
} from "@rien7/agent-inbox";
import { createTelemetry, memorySink } from "@rien7/agent-telemetry";
import { defineTool, holdWhen, ok, s } from "@rien7/agent-tools";
import {
  type Activity,
  type Agent,
  type AgentEvent,
  type AgentOptions,
  type ApprovalRequest,
  asyncTool,
  createAgent,
  memoryKv,
  watchParts,
} from "../src/index.ts";
import { type CrewPluginOptions, crew } from "../src/plugins/crew.ts";
import { journal } from "../src/plugins/journal.ts";
import { scriptedAdapter } from "../src/testing.ts";

const until = async (
  cond: () => boolean | Promise<boolean>,
  what: string,
  ms = 2_000,
) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 3));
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

/** Opens when told to. */
function gate() {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((r) => {
    open = r;
  });
  return { open, opened };
}
/** A tool that runs until its gate opens. */
const slow = (g: ReturnType<typeof gate>, name = "fetch") =>
  defineTool({
    name,
    title: "Fetch a page",
    description: "Fetch.",
    input: s.object({ url: s.string() }),
    effect: "read",
    run: async () => {
      await g.opened;
      return ok({}, "fetched");
    },
  });

/** What the events alone say is the case: to check against the snapshot. */
function follow() {
  const calls = new Map<string, unknown>();
  const work = new Map<string, unknown>();
  const workers = new Map<string, ReturnType<typeof follow>>();
  const approvals = new Set<string>();
  const it = {
    turn: null as string | null,
    hear(e: AgentEvent) {
      switch (e.kind) {
        case "turn_starting":
        case "turn_started":
        case "turn_stopping":
          it.turn = e.turn.state;
          return;
        case "turn_ending":
          it.turn = "ending";
          return;
        case "turn_ended":
          it.turn = null;
          return;
        case "approval":
          approvals.add(e.requestId);
          return;
        case "approval_ended":
          approvals.delete(e.requestId);
          return;
        case "tool":
          if (e.state === "ended") calls.delete(e.call.id);
          else calls.set(e.call.id, e.call);
          return;
        case "work":
          if (e.state === "ended") work.delete(e.work.id);
          else work.set(e.work.id, e.work);
          return;
        case "worker":
          if (e.event.kind === "opened") workers.set(e.agent, follow());
          else if (e.event.kind === "closed") workers.delete(e.agent);
          else workers.get(e.agent)?.hear(e.event);
      }
    },
    said: (): unknown => ({
      turn: it.turn,
      calls: [...calls.values()],
      work: [...work.values()],
      approvals: [...approvals],
      workers: [...workers].map(([id, w]) => [id, w.said()]),
    }),
  };
  return it;
}
const same = (a: Activity): unknown => ({
  turn: a.turn?.state ?? null,
  calls: a.calls,
  work: a.work,
  approvals: a.approvals.map((x) => x.requestId),
  workers: a.workers.map((w) => [w.agent, same(w)]),
});

async function rig(options: Partial<AgentOptions> = {}) {
  const inbox = createInbox({ store: createMemoryStore() });
  await inbox.saveStream(CHAT);
  const runtime = scriptedAdapter();
  const agent = await createAgent({
    id: "a",
    inbox,
    runtime,
    chat: "chat",
    ...fast,
    ...options,
  });
  const events: AgentEvent[] = [];
  // Whatever is heard is in the snapshot already.
  const told = follow();
  const apart: unknown[] = [];
  agent.on((e) => {
    events.push(e);
    told.hear(e);
    const now = same(agent.activity());
    if (!Bun.deepEquals(told.said(), now)) apart.push([e, told.said(), now]);
  });
  await agent.start();
  const turn = async () => {
    await inbox.append(
      "chat",
      { author: "p", body: { text: "go" } },
      { basis: null },
    );
    await until(() => agent.run.current()?.state === "active", "a turn");
  };
  const c = runtime.conversations.get("agent:a");
  if (!c) throw new Error("not attached");
  const end = async () => {
    const n = events.filter((e) => e.kind === "turn_ended").length;
    c.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(
      () => events.filter((e) => e.kind === "turn_ended").length > n,
      "the turn's end",
    );
  };
  const tools = () => events.flatMap((e) => (e.kind === "tool" ? [e] : []));
  /** The runtime's own record says this. */
  const record = (
    e:
      | { kind: "tool_started"; callId: string; tool: string }
      | { kind: "tool_ended"; callId: string; failed: boolean },
  ) => {
    const session = c.host.opens.at(-1)?.session as string;
    c.host.sink(session).record({ ...e, at: new Date().toISOString() });
  };
  return { inbox, runtime, agent, events, apart, turn, c, end, tools, record };
}

const team = (o: CrewPluginOptions = {}) =>
  crew({
    run: { ...fast.run, wake: fast.wake },
    ...o,
  });

describe("activity: tool calls", () => {
  test("a call in flight, with its title and since when; then how it ended", async () => {
    const g = gate();
    const r = await rig({ tools: [slow(g)] });
    await r.turn();
    const out = r.agent.call("fetch", { url: "x" });
    expect(r.agent.activity()).toMatchObject({
      agent: "a",
      conversation: "agent:a",
      turn: { state: "active", reason: "person", focus: ["chat"] },
    });
    const [call] = r.agent.activity().calls;
    expect(call).toEqual({
      id: expect.any(String),
      tool: "fetch",
      title: "Fetch a page",
      origin: "kit",
      stream: "chat",
      startedAt: expect.any(Number),
    });
    g.open();
    await out;
    expect(r.agent.activity().calls).toEqual([]);
    const bad = await r.agent.call("fetch", {});
    expect(bad.result.ok).toBe(false);
    expect(
      r.tools().map((e) => [e.state, e.state === "ended" ? e.outcome : null]),
    ).toEqual([
      ["started", null],
      ["ended", "ok"],
      ["started", null],
      ["ended", "invalid_input"],
    ]);
    expect(r.apart).toEqual([]);
    await r.agent.close();
  });

  test("the runtime's own tools too; those it leaves open end with the turn", async () => {
    const r = await rig();
    await r.turn();
    r.record({ kind: "tool_started", callId: "c1", tool: "Bash" });
    r.record({ kind: "tool_started", callId: "c2", tool: "Read" });
    r.record({ kind: "tool_started", callId: "c3", tool: "Grep" });
    expect(
      r.agent.activity().calls.map((c) => [c.id, c.tool, c.origin]),
    ).toEqual([
      ["c1", "Bash", "runtime"],
      ["c2", "Read", "runtime"],
      ["c3", "Grep", "runtime"],
    ]);
    r.record({ kind: "tool_ended", callId: "c1", failed: false });
    r.record({ kind: "tool_ended", callId: "c2", failed: true });
    await r.end();
    expect(r.agent.activity().calls).toEqual([]);
    const ended = r
      .tools()
      .flatMap((e) => (e.state === "ended" ? [[e.call.id, e.outcome]] : []));
    expect(ended).toEqual([
      ["c1", "ok"],
      ["c2", "failed"],
      ["c3", undefined],
    ]);
    // It was over before the turn was.
    const kinds = r.events.map((e) => e.kind);
    expect(kinds.lastIndexOf("tool")).toBeLessThan(
      kinds.lastIndexOf("turn_ended"),
    );
    expect(r.apart).toEqual([]);
    await r.agent.close();
  });

  test("a kit tool the runtime calls: one call by one id; under its own name, inside its record; never a guess between two", async () => {
    const g = gate();
    const r = await rig({ tools: [slow(g)] });
    await r.turn();
    const fetch = r.c.tools.find((t) => t.tool.name === "fetch");
    const kit = () =>
      r.agent.activity().calls.filter((c) => c.origin === "kit");
    // The same id on both sides.
    r.record({ kind: "tool_started", callId: "c1", tool: "fetch" });
    const one = fetch?.call({ url: "x" }, { callId: "c1" });
    expect(r.agent.activity().calls).toMatchObject([
      { id: "c1", origin: "kit", title: "Fetch a page" },
    ]);
    expect(kit()[0]?.parent).toBeUndefined();
    // Its own id, a prefixed name.
    r.record({ kind: "tool_started", callId: "c2", tool: "mcp__kit__fetch" });
    r.record({ kind: "tool_started", callId: "cx", tool: "prefetch" });
    const two = fetch?.call({ url: "y" });
    expect(kit().at(-1)?.parent).toBe("c2");
    // Two at once: nothing says which is which.
    r.record({ kind: "tool_started", callId: "c3", tool: "mcp__kit__fetch" });
    r.record({ kind: "tool_started", callId: "c4", tool: "mcp__kit__fetch" });
    const three = fetch?.call({ url: "z" });
    expect(kit()).toHaveLength(3);
    expect(kit().at(-1)?.parent).toBeUndefined();
    g.open();
    await Promise.all([one, two, three]);
    r.record({ kind: "tool_ended", callId: "c1", failed: false });
    expect(r.agent.activity().calls.map((c) => c.id)).toEqual([
      "c2",
      "cx",
      "c3",
      "c4",
    ]);
    expect(r.apart).toEqual([]);
    await r.agent.close();
  });

  test("a held call says it waits for an answer, and what came", async () => {
    const asked: ApprovalRequest[] = [];
    const g = gate();
    const answers = ["allow", "deny", { pending: "later" }] as const;
    const done = gate();
    done.open();
    const r = await rig({
      tools: [slow(done)],
      toolPolicies: [holdWhen({ match: () => true, reason: "confirm" })],
      approve: async (q) => {
        asked.push(q);
        await g.opened;
        return answers[asked.length - 1] ?? "deny";
      },
    });
    await r.turn();
    const out = r.agent.call("fetch", { url: "x" });
    await until(() => asked.length === 1, "asked");
    expect(r.agent.activity().calls[0]?.askedAt).toBeNumber();
    g.open();
    await out;
    await r.agent.call("fetch", { url: "y" });
    await r.agent.call("fetch", { url: "z" });
    expect(
      r
        .tools()
        .map((e) =>
          e.state === "answered"
            ? [e.state, e.answer, "askedAt" in e.call]
            : e.state === "ended"
              ? [e.state, e.outcome]
              : [e.state],
        ),
    ).toEqual([
      ["started"],
      ["asked"],
      ["answered", "allow", false],
      ["ended", "ok"],
      ["started"],
      ["asked"],
      ["answered", "deny", false],
      ["ended", "denied"],
      ["started"],
      ["asked"],
      ["answered", "pending", false],
      ["ended", "held"],
    ]);
    expect(r.apart).toEqual([]);
    await r.agent.close();
  });
});

describe("activity: work beside turns", () => {
  test("an async tool's job, past its call and its turn, until its result is written", async () => {
    const g = gate();
    const r = await rig({
      plugins: [
        {
          name: "jobs",
          setup: (ctx) => ({
            tools: [
              asyncTool(ctx, {
                name: "render",
                title: "Render",
                description: "Render a long report.",
                input: s.object({}),
                effect: "read",
                id: () => "j1",
                run: async () => {
                  await g.opened;
                  return ok({}, "rendered");
                },
              }),
            ],
          }),
        },
      ],
    });
    await r.turn();
    await r.agent.call("render", {});
    await r.agent.call("message_post", { text: "on it" });
    await r.end();
    expect(r.agent.activity()).toMatchObject({ turn: null, calls: [] });
    expect(r.agent.activity().work).toEqual([
      {
        id: "j1",
        plugin: "jobs",
        tool: "render",
        title: "Render",
        stream: "chat",
        startedAt: expect.any(Number),
        cancellable: true,
      },
    ]);
    g.open();
    await until(() => r.agent.activity().work.length === 0, "over");
    expect(
      (await r.inbox.history("chat", { limit: 9 })).at(-1)?.text,
    ).toContain("rendered");
    expect(r.apart).toEqual([]);
    await r.agent.close();
  });

  test("a plugin's own: told when it changes, not when it is said again", async () => {
    let work: (id: string, f: { status?: string } | null) => void = () => {};
    const r = await rig({
      plugins: [
        {
          name: "own",
          setup: (ctx) => {
            work = ctx.work;
            return {};
          },
        },
      ],
    });
    work("w", { status: "one" });
    const since = r.agent.activity().work[0]?.startedAt;
    work("w", { status: "one" });
    work("w", { status: "two" });
    expect(r.agent.activity().work).toEqual([
      { id: "w", plugin: "own", status: "two", startedAt: since as number },
    ]);
    work("w", null);
    work("w", null);
    expect(
      r.events.flatMap((e) =>
        e.kind === "work" ? [[e.state, e.work.status]] : [],
      ),
    ).toEqual([
      ["started", "one"],
      ["changed", "two"],
      ["ended", "two"],
    ]);
    await r.agent.close();
  });
});

describe("activity: workers", () => {
  test("no wiring at construction: a worker's turn, its tool call's start and end, its task", async () => {
    const g = gate();
    const r = await rig({
      plugins: [team({ max: 1, worker: { tools: [slow(g)] } })],
    });
    await r.turn();
    const started = await r.agent.call("task_start", {
      title: "look",
      brief: "do it",
    });
    const t = (started.result as { value: { id: string; worker: string } })
      .value;
    await until(
      () => r.agent.activity().workers[0]?.turn?.state === "active",
      "the worker's turn",
    );
    // One at a time: the second task waits for a worker.
    await r.agent.call("task_start", { title: "more", brief: "then this" });
    expect(r.agent.activity().work).toMatchObject([
      {
        plugin: "crew",
        id: t.id,
        title: "look",
        status: "running",
        agent: t.worker,
        stream: t.id,
      },
      { title: "more", status: "queued" },
    ]);

    const w = r.runtime.conversations.get(`task:${t.id}`);
    const out = w?.call("fetch", { url: "x" });
    const [worker] = r.agent.activity().workers;
    expect(worker).toMatchObject({
      agent: t.worker,
      conversation: `task:${t.id}`,
      calls: [{ tool: "fetch", title: "Fetch a page", origin: "kit" }],
      workers: [],
    });
    // The lead's own calls are the lead's.
    expect(r.agent.activity().calls).toEqual([]);
    g.open();
    await out;
    expect(r.agent.activity().workers[0]?.calls).toEqual([]);
    const heard = r.events.flatMap((e) =>
      e.kind === "worker" && e.agent === t.worker ? [e.event] : [],
    );
    expect(
      heard.flatMap((e) =>
        e.kind === "tool" && e.call.tool === "fetch" ? [e.state] : [],
      ),
    ).toEqual(["started", "ended"]);
    expect(heard[0]).toEqual({ kind: "opened" });
    expect(heard.map((e) => e.kind)).toContain("turn_started");

    // Its runtime asks: the request is the worker's.
    w?.driver.emit({ kind: "approval", requestId: "q1", type: "permission" });
    expect(r.agent.activity().workers[0]?.approvals).toMatchObject([
      { requestId: "q1", type: "permission" },
    ]);
    w?.driver.emit({ kind: "approval_answered", requestId: "q1" });

    // Done: the task is over, the worker goes, the next one comes.
    await w?.call("task_report", { status: "done", text: "found" });
    w?.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(
      () =>
        r.agent.activity().workers.length === 1 &&
        r.agent.activity().workers[0]?.agent !== t.worker &&
        r.agent.activity().work[0]?.status === "running",
      "the next worker",
    );
    const task = r.events.flatMap((e) =>
      e.kind === "work" && e.work.id === t.id ? [[e.state, e.work.status]] : [],
    );
    expect(task[0]?.[0]).toBe("started");
    // Once, though the crew says it again as the worker is released.
    expect(task.filter(([state]) => state === "ended")).toEqual([
      ["ended", "done"],
    ]);
    expect(
      r.events.some(
        (e) =>
          e.kind === "worker" &&
          e.agent === t.worker &&
          e.event.kind === "closed",
      ),
    ).toBe(true);
    // What is the worker's never reads as the lead's.
    expect(r.events.filter((e) => e.kind === "turn_started")).toHaveLength(1);
    expect(r.apart).toEqual([]);
    await r.agent.close();
    expect(r.agent.activity()).toEqual({
      agent: "a",
      conversation: "agent:a",
      turn: null,
      next: null,
      held: [],
      approvals: [],
      tasks: [],
      background: null,
      calls: [],
      work: [],
      workers: [],
    });
  });

  test("the lead's events while a worker's turn is taken and not told yet: the worker reads as it was last told", async () => {
    const kv = memoryKv();
    const g = gate();
    let held = false;
    const r = await rig({
      store: {
        ...kv,
        // The record that the runtime has the worker's turn, before it is told.
        put: async (key, value) => {
          const turn = (value as { turn?: { state?: string } } | null)?.turn;
          if (key.startsWith("run/worker:") && turn?.state === "active") {
            held = true;
            await g.opened;
          }
          await kv.put(key, value);
        },
      },
      plugins: [team()],
    });
    await r.turn();
    await r.agent.call("task_start", { title: "look", brief: "do it" });
    await until(() => held, "the worker's record");
    // Heard of between the two.
    await r.agent.call("message_post", { text: "on it" });
    expect(r.agent.activity().workers[0]?.turn?.state).toBe("starting");
    g.open();
    await until(
      () => r.agent.activity().workers[0]?.turn?.state === "active",
      "the worker's turn",
    );
    expect(
      r.events.flatMap((e) =>
        e.kind === "worker" && e.event.kind.startsWith("turn_")
          ? [e.event.kind]
          : [],
      ),
    ).toEqual(["turn_starting", "turn_started"]);
    expect(r.apart).toEqual([]);
    await r.agent.close();
  });

  test("after a restart, tasks that still queue are there", async () => {
    const store = memoryKv();
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(CHAT);
    const make = () =>
      createAgent({
        id: "a",
        inbox,
        runtime: scriptedAdapter(),
        chat: "chat",
        store,
        plugins: [plugin],
        ...fast,
      });
    let plugin = team({ max: 1 });
    const first = await make();
    await first.start();
    await plugin.crew().create({ title: "one", brief: "x" });
    await plugin.crew().create({ title: "two", brief: "y" });
    await first.close();
    plugin = team({ max: 1 });
    const again = await make();
    await again.start();
    expect(again.activity().work.map((w) => [w.title, w.status])).toEqual([
      ["one", "running"],
      ["two", "queued"],
    ]);
    await again.close();
  });

  test("a task with no time of its own keeps the one it was first told at", async () => {
    const store = createMemoryStore();
    const real = createInbox({ store });
    // A record that does not say when.
    const inbox: typeof real = {
      ...real,
      history: async (...a) =>
        (await real.history(...a)).map((e) => ({ ...e, at: "" })),
    };
    // No two readings are the same.
    let read = 0;
    const plugin = team();
    const r = await rig({
      inbox,
      plugins: [plugin],
      now: () => new Date(Date.now() + ++read),
    });
    await inbox.saveStream(CHAT);
    const task = await plugin.crew().create({ title: "one", brief: "x" });
    expect(task.startedAt).toBe("");
    const report = (text: string) =>
      r.runtime.conversations
        .get(`task:${task.id}`)
        ?.call("task_report", { status: "progress", text });
    // The crew says the task again for each report; what it is stays the same.
    let said = 0;
    plugin.crew().on((e) => {
      if (e.kind === "task") said++;
    });
    await until(
      () => r.agent.activity().workers[0]?.turn?.state === "active",
      "the worker's turn",
    );
    const n = said;
    await report("one step");
    await report("and another");
    await until(() => said >= n + 2, "said again");
    const work = r.events.flatMap((e) => (e.kind === "work" ? [e] : []));
    expect(new Set(work.map((e) => e.work.startedAt)).size).toBe(1);
    expect(work.map((e) => [e.state, e.work.status])).toEqual([
      ["started", "running"],
    ]);
    await r.agent.close();
  });

  test("closed, it hears no more of an agent it spawned that goes on, and says nothing", async () => {
    let worker: Agent | undefined;
    const opened = gate();
    opened.open();
    const r = await rig({
      plugins: [
        {
          name: "spawner",
          setup: (ctx) => ({
            start: async () => {
              worker = await ctx.spawn({
                id: "w",
                conversation: "w",
                tools: [slow(opened, "look")],
              });
              await worker.start();
            },
          }),
        },
      ],
    });
    expect(r.agent.activity().workers.map((w) => w.agent)).toEqual(["w"]);
    await r.agent.close();
    const n = r.events.length;
    await worker?.call("look", {});
    expect(r.events).toHaveLength(n);
    await worker?.close();
    expect(r.events).toHaveLength(n);

    // Each is let go of, not only unheard.
    let listening = 0;
    const parts = watchParts(Date.now);
    parts.spawned({
      ...(worker as Agent),
      on: () => {
        listening++;
        return () => listening--;
      },
    });
    expect(listening).toBe(1);
    parts.close();
    expect(listening).toBe(0);
  });

  test("watchParts, deprecated, is as it was: calls, work and workers in one", () => {
    const parts = watchParts(() => 5);
    const heard: string[] = [];
    parts.on((e) => {
      // What is heard of is in the snapshot already.
      const { calls, work } = parts.activity();
      heard.push(
        `${e.kind} ${"state" in e ? e.state : ""} ${calls.length} ${work.length}`,
      );
    });
    const at = "1970-01-01T00:00:00.007Z";
    parts.recorded({
      kind: "tool_started",
      callId: "r",
      tool: "mcp__kit__save",
      at,
    } as never);
    const call = { id: "c", tool: "save", at: 7 };
    parts.tool(
      { kind: "started", ...call, input: {}, detail: "" } as never,
      "s",
    );
    expect(parts.activity().calls).toMatchObject([
      { id: "r", origin: "runtime" },
      { id: "c", origin: "kit", parent: "r", stream: "s" },
    ]);
    parts.asking("c")("allow");
    parts.work("p", "w", { kind: "k", title: "t" } as never);
    parts.tool({ kind: "ended", ...call, outcome: "ok" } as never);
    parts.turnEnded();
    expect(heard).toEqual([
      "tool started 1 0",
      "tool started 2 0",
      "tool asked 2 0",
      "tool answered 2 0",
      "work started 2 1",
      "tool ended 1 1",
      "tool ended 0 1",
    ]);
    parts.work("p", "w", null);
    parts.recorded({
      kind: "tool_started",
      callId: "r2",
      tool: "x",
      at,
    } as never);
    parts.close();
    expect(parts.activity()).toEqual({ calls: [], work: [], workers: [] });
  });

  test("a worker that cannot start is no worker", async () => {
    const r = await rig({
      plugins: [
        team({
          worker: {
            plugins: [
              {
                name: "broken",
                setup: () => ({
                  start: async () => {
                    throw new Error("no disk");
                  },
                }),
              },
            ],
          },
        }),
      ],
    });
    await r.turn();
    await r.agent.call("task_start", { title: "t", brief: "x" });
    await until(() => r.agent.activity().work.length === 0, "failed");
    expect(r.agent.activity().workers).toEqual([]);
    expect(
      r.events.flatMap((e) => (e.kind === "worker" ? [e.event.kind] : [])),
    ).toEqual(["opened", "closed"]);
    await r.agent.close();
  });
});

describe("a stalled turn", () => {
  test("what the watchdog observed is kept in the journal and in telemetry", async () => {
    const j = journal();
    const sink = memorySink();
    const telemetry = createTelemetry({ sinks: [sink] });
    const r = await rig({
      plugins: [j],
      telemetry,
      turnPolicies: [],
      run: { ...fast.run, watchdogMs: 30 },
    });
    await r.turn();
    await until(() => r.events.some((e) => e.kind === "turn_ended"), "stopped");
    const e = r.events.find((x) => x.kind === "stalled");
    if (e?.kind !== "stalled") throw new Error("not stalled");
    const { quietMs, last } = e;
    expect([quietMs >= 25, last]).toEqual([true, "turn_started"]);
    const [kept] = await j.list();
    expect(kept?.steps).toMatchObject([{ kind: "stalled", quietMs, last }]);
    await r.agent.close();
    const traces = await sink.traces();
    const points = (
      await Promise.all(traces.map((t) => sink.events(t.trace)))
    ).flat();
    expect(
      points.find((p) => p.kind === "point" && p.type === "stalled"),
    ).toMatchObject({ attrs: { quietMs, last } });
  });
});

describe("activity: listening", () => {
  test("one that throws stops nothing; one that left hears nothing", async () => {
    const r = await rig();
    r.agent.on(() => {
      throw new Error("listener down");
    });
    const heard: AgentEvent[] = [];
    const off = r.agent.on((e) => heard.push(e));
    await r.turn();
    await r.agent.call("message_post", { text: "hi" });
    expect(heard.map((e) => e.kind)).toContain("tool");
    off();
    const n = heard.length;
    await r.end();
    expect(heard).toHaveLength(n);
    expect(r.events.some((e) => e.kind === "error")).toBe(false);
    await r.agent.close();
  });
});
