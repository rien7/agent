import { describe, expect, test } from "bun:test";
import {
  createInbox,
  createMemoryStore,
  type Inbox,
  type Stream,
} from "@rien7/agent-inbox";
import { createTelemetry, memorySink } from "@rien7/agent-telemetry";
import {
  type Leeway,
  ok,
  s,
  type Tool,
  type ToolResult,
} from "@rien7/agent-tools";
import {
  type AgentEvent,
  type AgentOptions,
  type AgentPlugin,
  type ApplyHeld,
  type ApprovalRequest,
  asyncTool,
  type CancelWork,
  createAgent,
  memoryKv,
  type ToolSet,
  type TurnScope,
  type WorkFacts,
} from "../src/index.ts";
import { crew } from "../src/plugins/crew.ts";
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

async function rig(
  options: Partial<AgentOptions> = {},
  over: (inbox: Inbox) => Inbox = (i) => i,
) {
  const inbox = over(createInbox({ store: createMemoryStore() }));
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
  // What the events alone say is under way, against the snapshot at each.
  const work = new Map<string, unknown>();
  const apart: unknown[] = [];
  agent.on((e) => {
    events.push(e);
    const now = agent.activity();
    if (e.kind === "work") {
      if (e.state === "ended") work.delete(e.work.id);
      else work.set(e.work.id, e.work);
      if (!Bun.deepEquals([...work.values()], now.work)) apart.push([e, now]);
    } else if (e.kind === "background") {
      const { stopping, cancellable } = now.background ?? {};
      const said = {
        started: [undefined, true],
        ended: [undefined, undefined],
      };
      const want = said[e.state as "started"] ?? [true, undefined];
      if (!Bun.deepEquals([stopping, cancellable], want)) apart.push([e, now]);
    }
  });
  await agent.start();
  const c = runtime.conversations.get("agent:a");
  if (!c) throw new Error("not attached");
  const turn = async () => {
    await inbox.append(
      "chat",
      { author: "p", body: { text: "go" } },
      { basis: null },
    );
    await until(() => agent.run.current()?.state === "active", "a turn");
  };
  const end = async () => {
    c.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => agent.activity().turn === null, "the turn's end");
  };
  /** What jobs wrote in a stream. */
  const written = async (stream = "chat") =>
    (await inbox.history(stream, { limit: 50 })).filter(
      (e) => e.author.id === "jobs",
    );
  const states = () =>
    events.flatMap((e) =>
      e.kind === "work"
        ? [
            [
              e.state,
              e.work.stopping
                ? "stopping"
                : e.work.cancellable
                  ? "cancellable"
                  : null,
            ],
          ]
        : [],
    );
  return {
    inbox,
    runtime,
    agent,
    events,
    apart,
    c,
    turn,
    end,
    written,
    states,
  };
}

/** A tool `render` whose job does what `run` does. */
const jobs = (
  run: (signal: AbortSignal) => Promise<ToolResult>,
  leeway?: Leeway,
): AgentPlugin => ({
  name: "jobs",
  setup: (ctx) => {
    let n = 0;
    const only = (set: ToolSet<TurnScope>): ToolSet<TurnScope> =>
      leeway
        ? {
            ...set,
            tools: (set.tools as Tool<TurnScope>[]).map((t) => ({
              ...t,
              leeway,
            })),
          }
        : set;
    return {
      tools: [
        only(
          asyncTool(ctx, {
            name: "render",
            description: "Render a long report.",
            input: s.object({}),
            effect: "read",
            id: () => `j${++n}`,
            run: (_, job) => run(job.signal),
          }),
        ),
      ],
    };
  },
});
const untilAborted = (signal: AbortSignal) =>
  new Promise<ToolResult>((_, no) => {
    signal.addEventListener("abort", () => no(new Error("aborted")));
  });

describe("cancel: an async tool's job", () => {
  test("in the middle of it: its signal aborts, the agent is told who and why, once", async () => {
    let began = false;
    let aborted = false;
    const r = await rig({
      plugins: [
        jobs(async (signal) => {
          began = true;
          signal.addEventListener("abort", () => {
            aborted = true;
          });
          return untilAborted(signal);
        }),
      ],
    });
    await r.turn();
    await r.agent.call("render", {});
    await r.agent.call("message_post", { text: "on it" });
    await r.end();
    await until(() => began, "the job");
    const [item] = r.agent.activity().work;
    expect(item).toMatchObject({ id: "j1", cancellable: true });
    if (!item) throw new Error("no job");

    const how = { by: "p", reason: "not needed" };
    // Two at once: one of them does it.
    expect(
      await Promise.all([
        r.agent.cancel(item, how),
        r.agent.cancel(item, { by: "q" }),
      ]),
    ).toEqual(["cancelled", "already_over"]);
    expect(aborted).toBe(true);
    // Recorded by the time it resolves.
    const [entry] = await r.written();
    expect(entry?.text).toContain("the job was cancelled by p: not needed");
    expect(entry?.data).toEqual({
      job: "j1",
      tool: "render",
      ok: false,
      error: "cancelled",
      by: "p",
    });
    await until(() => r.agent.activity().work.length === 0, "over");
    expect(r.states()).toEqual([
      ["started", "cancellable"],
      ["changed", "stopping"],
      ["ended", "stopping"],
    ]);
    // It wakes the agent as a result does.
    await until(() => r.c.sent().length === 2, "woken");
    expect(r.c.sent().at(-1)).toContain("cancelled by p");
    expect(await r.agent.cancel(item)).toBe("already_over");
    expect(await r.written()).toHaveLength(1);
    expect(r.apart).toEqual([]);
    await r.agent.close();
    expect(await r.agent.cancel(item)).toBe("not_found");
  });

  test("after it ended: nothing more is written; one never listed is not found", async () => {
    const r = await rig({
      plugins: [jobs(async () => ok({}, "rendered"))],
    });
    await r.turn();
    await r.agent.call("render", {});
    await until(
      () => r.events.some((e) => e.kind === "work" && e.state === "ended"),
      "over",
    );
    const cancel = (id: string, plugin = "jobs") =>
      r.agent.cancel({ plugin, id }, { by: "p" });
    expect(await cancel("j1")).toBe("already_over");
    expect(await cancel("j2")).toBe("not_found");
    expect(await cancel("j1", "other")).toBe("not_found");
    const all = await r.written();
    expect(all.map((e) => e.data?.ok)).toEqual([true]);
    expect(r.states()).toHaveLength(2);
    await r.agent.close();
  });

  test("one that ignores its signal: told at once, listed until it stops, its result dropped", async () => {
    let release: (r: ToolResult) => void = () => {};
    let began = false;
    const r = await rig({
      plugins: [
        jobs(() => {
          began = true;
          return new Promise((x) => {
            release = x;
          });
        }),
      ],
    });
    await r.turn();
    await r.agent.call("render", {});
    await until(() => began, "the job");
    const cancel = () =>
      r.agent.cancel({ plugin: "jobs", id: "j1" }, { by: "p" });
    expect(await cancel()).toBe("cancelled");
    expect(await r.written()).toHaveLength(1);
    const [item] = r.agent.activity().work;
    expect(item).toMatchObject({ id: "j1", stopping: true });
    expect(item).not.toHaveProperty("cancellable");
    expect(await cancel()).toBe("already_over");
    release(ok({}, "rendered"));
    await until(() => r.agent.activity().work.length === 0, "over");
    const all = await r.written();
    expect(all.map((e) => e.data?.error)).toEqual(["cancelled"]);
    expect(r.apart).toEqual([]);
    await r.agent.close();
  });

  test("before it began: it never does", async () => {
    let began = false;
    const r = await rig({
      plugins: [
        jobs(async () => {
          began = true;
          return ok({}, "rendered");
        }),
      ],
    });
    await r.turn();
    // As soon as it is heard of, inside the call that starts it.
    let outcome: Promise<string> | undefined;
    r.agent.on((e) => {
      if (e.kind === "work" && e.state === "started")
        outcome = r.agent.cancel(e.work);
    });
    await r.agent.call("render", {});
    expect(await outcome).toBe("cancelled");
    await until(() => r.agent.activity().work.length === 0, "over");
    expect(began).toBe(false);
    const [entry, ...more] = await r.written();
    expect(more).toEqual([]);
    expect(entry?.text).toContain("the job was cancelled");
    expect(entry?.data).not.toHaveProperty("by");
    await r.agent.close();
  });

  test("not recorded: it says so, and can be asked again", async () => {
    let down = false;
    let began = false;
    const r = await rig(
      {
        plugins: [
          jobs(() => {
            began = true;
            return new Promise(() => {});
          }),
        ],
      },
      (inbox) => ({
        ...inbox,
        append: async (...a) => {
          if (down) throw new Error("disk full");
          return inbox.append(...a);
        },
      }),
    );
    await r.turn();
    await r.agent.call("render", {});
    const item = { plugin: "jobs", id: "j1" };
    await until(() => began, "the job");
    down = true;
    await expect(r.agent.cancel(item, { by: "p" })).rejects.toThrow(
      "disk full",
    );
    expect(r.agent.activity().work[0]?.cancellable).toBe(true);
    down = false;
    // The first cancel is the one that is recorded.
    expect(await r.agent.cancel(item, { by: "q" })).toBe("cancelled");
    expect((await r.written()).map((e) => e.data?.by)).toEqual(["p"]);
    expect(r.apart).toEqual([]);
    await r.agent.close();
  });
});

describe("cancel: a crew's task", () => {
  const team = (o: Parameters<typeof crew>[0] = {}) =>
    crew({ run: { ...fast.run, wake: fast.wake }, ...o });

  test("running or queued, by the crew's own stop: one `stopped`, by whoever did it", async () => {
    const plugin = team({ max: 1 });
    const r = await rig({ plugins: [plugin] });
    const one = await plugin.crew().create({ title: "one", brief: "x" });
    const two = await plugin.crew().create({ title: "two", brief: "y" });
    await until(
      () => r.agent.activity().workers[0]?.turn?.state === "active",
      "the worker's turn",
    );
    const listed = r.agent.activity().work;
    expect(listed.map((w) => [w.status, w.cancellable])).toEqual([
      ["running", true],
      ["queued", true],
    ]);
    const how = { by: "p", reason: "enough" };
    const item = (id: string) => ({ plugin: "crew", id });
    expect(await r.agent.cancel(item(two.id), how)).toBe("cancelled");
    expect(
      await Promise.all([
        r.agent.cancel(item(one.id), how),
        r.agent.cancel(item(one.id), how),
      ]),
    ).toEqual(["cancelled", "already_over"]);
    expect(r.agent.activity()).toMatchObject({ work: [], workers: [] });
    expect(await r.agent.cancel(item(one.id), how)).toBe("already_over");
    for (const t of [one, two]) {
      const line = await plugin.crew().timeline(t.id);
      expect(
        line.flatMap((x) => (x.kind === "stopped" ? [[x.by, x.text]] : [])),
      ).toEqual([["p", "stopped by p: enough"]]);
      const ended = r.events.flatMap((e) =>
        e.kind === "work" && e.state === "ended" && e.work.id === t.id
          ? [e.work.status]
          : [],
      );
      expect(ended).toEqual(["cancelled"]);
    }
    expect(r.apart).toEqual([]);

    // Reopened, it is work again.
    await plugin.crew().send(one.id, "go on");
    expect(r.agent.activity().work).toMatchObject([
      { id: one.id, cancellable: true },
    ]);
    expect(await r.agent.cancel(item(one.id), how)).toBe("cancelled");
    await r.agent.close();
  });

  test("the lead learns of it; with nobody named, it is not said to be the lead", async () => {
    const plugin = team();
    const r = await rig({ plugins: [plugin] });
    for (const [i, by] of (["p", undefined] as const).entries()) {
      const t = await plugin.crew().create({ title: "one", brief: "x" });
      expect(r.c.sent()).toHaveLength(i);
      const item = { plugin: "crew", id: t.id };
      expect(await r.agent.cancel(item, by ? { by } : {})).toBe("cancelled");
      await until(() => r.c.sent().length === i + 1, "the lead is woken");
      expect(r.agent.run.current()?.focus).toEqual([t.id]);
      const [end] = (await r.inbox.history(t.id, { limit: 50 })).slice(-1);
      expect(end?.author.id).toBe("crew");
      expect(end?.data).toEqual({ task: "cancelled", ...(by ? { by } : {}) });
      await until(() => r.agent.run.current()?.state === "active", "its turn");
      await r.inbox.seen("a", t.id, end?.seq ?? 0);
      await r.end();
    }
    await r.agent.close();
  });

  test("reported done: already over, and its record stays as it is", async () => {
    const plugin = team();
    const r = await rig({ plugins: [plugin] });
    const t = await plugin.crew().create({ title: "one", brief: "x" });
    await until(
      () => r.agent.activity().workers[0]?.turn?.state === "active",
      "the worker's turn",
    );
    await r.runtime.conversations
      .get(`task:${t.id}`)
      ?.call("task_report", { status: "done", text: "found" });
    const got = await r.agent.cancel({ plugin: "crew", id: t.id }, { by: "p" });
    expect(got).toBe("already_over");
    const line = await plugin.crew().timeline(t.id);
    expect(line.map((x) => x.kind)).toEqual(["brief", "done"]);
    await r.agent.close();
  });

  for (const first of ["cancelled", "done"] as const)
    test(`done and a cancel at once, ${first} written first: one end, and the other is told`, async () => {
      const go = new Map<string, () => void>();
      const plugin = team();
      const r = await rig({ plugins: [plugin] }, (inbox) => ({
        ...inbox,
        append: async (...a) => {
          const kind = a[1].body.data?.task;
          if (kind === "done" || kind === "cancelled")
            await new Promise<void>((x) => go.set(kind, x));
          return inbox.append(...a);
        },
      }));
      const t = await plugin.crew().create({ title: "one", brief: "x" });
      await until(
        () => r.agent.activity().workers[0]?.turn?.state === "active",
        "the worker's turn",
      );
      const cancel = r.agent.cancel({ plugin: "crew", id: t.id }, { by: "p" });
      const report = r.runtime.conversations
        .get(`task:${t.id}`)
        ?.call("task_report", { status: "done", text: "found" });
      // Both have found it running.
      await until(() => go.size === 2, "both decided");
      go.get(first)?.();
      await (first === "done" ? report : cancel);
      go.get(first === "done" ? "cancelled" : "done")?.();
      expect(await cancel).toBe(
        first === "done" ? "already_over" : "cancelled",
      );
      const told = await report;
      expect(told?.result.ok).toBe(first === "done");
      if (first === "cancelled") expect(told?.text).toContain("was stopped");
      expect((await plugin.crew().timeline(t.id)).map((x) => x.kind)).toEqual([
        "brief",
        first === "done" ? "done" : "stopped",
      ]);

      // The lead is woken for the one end, once.
      await until(() => r.agent.run.current()?.state === "active", "woken");
      const st = await r.inbox.stream(t.id);
      await r.inbox.seen("a", t.id, st?.seq ?? 0);
      await r.end();
      await new Promise((x) => setTimeout(x, 60));
      expect(r.c.sent()).toHaveLength(1);
      await r.agent.close();
    });

  test("a resend its worker had to come goes with it, also when it is reopened", async () => {
    const plugin = team({
      run: {
        ...fast.run,
        wake: fast.wake,
        policies: [
          (end) =>
            end.outcome === "failed" ? { resend: true, delayMs: 80 } : null,
        ],
      },
    });
    const r = await rig({ store: memoryKv(), plugins: [plugin] });
    const t = await plugin.crew().create({ title: "one", brief: "do x" });
    const worker = () => r.runtime.conversations.get(`task:${t.id}`);
    const now = () => r.agent.activity().workers[0];
    await until(() => now()?.turn?.state === "active", "its turn");
    worker()?.driver.emit({ kind: "turn_ended", outcome: "failed" });
    await until(() => now()?.next?.reason !== undefined, "a resend to come");
    const old = worker();
    expect(
      await r.agent.cancel({ plugin: "crew", id: t.id }, { by: "p" }),
    ).toBe("cancelled");
    await plugin.crew().send(t.id, "do y");
    await until(() => now()?.turn?.state === "active", "reopened");
    expect(now()?.turn).toMatchObject({ attempt: 1, reason: "person" });
    await new Promise((x) => setTimeout(x, 120));
    expect(old?.sent()).toHaveLength(1);
    expect(worker()?.sent()).toHaveLength(1);
    expect(worker()?.sent()[0]).toContain("do y");
    await r.agent.close();
  });

  test("a worker's own work, under its agent's id", async () => {
    const plugin = team({
      worker: {
        plugins: [
          jobs(untilAborted),
          {
            name: "idle",
            setup: (ctx) => ({
              start: async () =>
                ctx.background("tidy", async (signal) => {
                  await untilAborted(signal).catch(() => undefined);
                }),
            }),
          },
        ],
      },
      // Its brief waits a little: idle work comes first.
      run: { ...fast.run, wake: { quietMs: 150, maxWaitMs: 150 } },
    });
    const r = await rig({ plugins: [plugin] });
    const t = await plugin.crew().create({ title: "one", brief: "x" });
    const worker = () => r.agent.activity().workers[0];
    const name = { name: "idle:tidy" };
    await until(() => worker()?.background?.cancellable === true, "idle work");
    expect(await r.agent.cancel(name)).toBe("not_found");
    expect(await r.agent.cancel(name, { agent: t.worker })).toBe("cancelled");
    await until(() => worker()?.turn?.state === "active", "its turn");
    await r.runtime.conversations.get(`task:${t.id}`)?.call("render", {});
    const [job] = worker()?.work ?? [];
    if (!job) throw new Error("no job");
    expect(await r.agent.cancel(job, { by: "p" })).toBe("not_found");
    expect(await r.agent.cancel(job, { by: "p", agent: "nobody" })).toBe(
      "not_found",
    );
    expect(await r.agent.cancel(job, { by: "p", agent: t.worker })).toBe(
      "cancelled",
    );
    await until(() => worker()?.work.length === 0, "over");
    expect((await r.written(t.id)).map((e) => e.data?.by)).toEqual(["p"]);
    await r.agent.close();
  });
});

describe("cancel: the rest", () => {
  test("idle work, with who did it in telemetry; the runtime's own tasks cannot be", async () => {
    const sink = memorySink();
    const r = await rig({
      telemetry: createTelemetry({ sinks: [sink] }),
      plugins: [
        {
          name: "own",
          setup: (ctx) => ({
            start: async () =>
              ctx.background("tidy", async (signal) => {
                await untilAborted(signal).catch(() => undefined);
              }),
          }),
        },
      ],
    });
    await until(() => r.agent.activity().background !== null, "idle work");
    const { background } = r.agent.activity();
    if (!background) throw new Error("none");
    const how = { by: "p", reason: "too loud" };
    expect(await r.agent.cancel(background, how)).toBe("cancelled");
    await until(() => r.agent.activity().background === null, "over");
    expect(await r.agent.cancel(background, how)).toBe("already_over");
    expect(r.events.filter((e) => e.kind === "background")).toEqual([
      { kind: "background", name: "own:tidy", state: "started" },
      { kind: "background", name: "own:tidy", state: "cancelled", ...how },
      { kind: "background", name: "own:tidy", state: "ended" },
    ]);
    r.c.driver.emit({ kind: "task_started", taskId: "t1", type: "shell" });
    const [task] = r.agent.activity().tasks;
    if (!task) throw new Error("no task");
    expect(task).not.toHaveProperty("cancellable");
    expect(await r.agent.cancel(task, how)).toBe("not_cancellable");
    expect(r.agent.activity().tasks).toHaveLength(1);
    expect(r.apart).toEqual([]);
    await r.agent.close();
    const all = (
      await Promise.all((await sink.traces()).map((t) => sink.events(t.trace)))
    ).flat();
    expect(all).toContainEqual(
      expect.objectContaining({
        kind: "end",
        status: "aborted",
        attrs: expect.objectContaining({ state: "cancelled", by: "p" }),
      }),
    );
  });

  test("no policy sees it, the widening hold neither; a job held first is no job until it is allowed", async () => {
    const asked: ApprovalRequest[] = [];
    const seen: string[] = [];
    const approvals = {} as { run?: () => Promise<void> };
    const r = await rig({
      calls: {
        policies: [
          {
            id: "see",
            before: async (c) => {
              seen.push(c.tool);
              return { allow: true };
            },
          },
        ],
        widening: { apply: "on_answer" },
      },
      approve: Object.assign(
        async (q: ApprovalRequest) => {
          asked.push(q);
          return "pending" as const;
        },
        {
          applies: (_: string, run: ApplyHeld) => {
            approvals.run = async () => {
              const q = asked[0];
              if (q?.kind !== "tool" || !q.apply) throw new Error("not held");
              await run(q.apply, {
                ask: "k1",
                store: memoryKv(),
                tell: async () => undefined,
              });
            };
            return () => undefined;
          },
        },
      ),
      plugins: [jobs(untilAborted, "widens")],
    });
    const item = { plugin: "jobs", id: "j1" };
    await r.turn();
    const held = await r.agent.call("render", {});
    expect(held.result).toMatchObject({ error: { code: "held" } });
    expect(r.agent.activity().work).toEqual([]);
    expect(await r.agent.cancel(item, { by: "p" })).toBe("not_found");
    // Allowed: the call runs, and what it began is work like any other.
    await approvals.run?.();
    expect(r.agent.activity().work).toMatchObject([{ id: "j1" }]);
    await r.agent.call("message_post", { text: "on it" });
    await r.end();
    const before = [...seen];
    expect(await r.agent.cancel(item, { by: "p" })).toBe("cancelled");
    expect((await r.written()).map((e) => e.data?.by)).toEqual(["p"]);
    expect(asked).toHaveLength(1);
    expect(seen).toEqual(before);
    await r.agent.close();
  });

  test("a plugin's own work: only while it says how; one that fails to stop goes on", async () => {
    let work: (id: string, f: WorkFacts | null, c?: CancelWork) => void =
      () => {};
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
    const item = { plugin: "own", id: "w" };
    work("w", { status: "one" });
    expect(await r.agent.cancel(item)).toBe("not_cancellable");
    const asked: unknown[] = [];
    let fails = true;
    const stop: CancelWork = (how) => {
      asked.push(how);
      if (fails) throw new Error("busy");
      return true;
    };
    work("w", { status: "one" }, stop);
    expect(r.agent.activity().work[0]?.cancellable).toBe(true);
    await expect(r.agent.cancel(item, { by: "p" })).rejects.toThrow("busy");
    expect(r.agent.activity().work[0]?.cancellable).toBe(true);
    fails = false;
    expect(await r.agent.cancel(item, { by: "p", reason: "x" })).toBe(
      "cancelled",
    );
    // Said again while it stops: it still does.
    work("w", { status: "two" }, stop);
    expect(r.agent.activity().work[0]).toMatchObject({
      status: "two",
      stopping: true,
    });
    expect(await r.agent.cancel(item)).toBe("already_over");
    expect(asked).toEqual([{ by: "p" }, { by: "p", reason: "x" }]);
    work("w", null);
    // The same id again is new work; and what it no longer says how to cancel cannot be.
    work("w", { status: "one" }, stop);
    work("w", { status: "one" });
    expect(await r.agent.cancel(item)).toBe("not_cancellable");
    expect(r.apart).toEqual([]);
    await r.agent.close();
  });
});
