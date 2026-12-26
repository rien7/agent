import { describe, expect, test } from "bun:test";
import {
  createInbox,
  createMemoryStore,
  type Inbox,
  type InboxTool,
  inboxSource,
  inboxTools,
  type Stream,
} from "@rien7/agent-inbox";
import { invoke } from "@rien7/agent-tools";
import {
  CREW,
  type Crew,
  createCrew,
  startWorkerRun,
  taskClassify,
  taskResumed,
  taskWaiting,
} from "../src/crew.ts";
import { createRun, type Run } from "../src/index.ts";
import { type ScriptedDriver, scriptedDriver } from "../src/testing.ts";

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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const CHAT: Stream = {
  id: "chat",
  kind: "chat",
  members: [
    { id: "p", kind: "person", name: "P" },
    { id: "lead", kind: "agent" },
  ],
  bindings: [],
};

interface Worker {
  driver: ScriptedDriver;
  sends: string[];
  closed: boolean;
  scope: () => { reader: string; stream?: string; turn: string } | null;
}

function rig(
  opts: { max?: number; inbox?: Inbox; workers?: Map<string, Worker> } = {},
) {
  const inbox = opts.inbox ?? createInbox({ store: createMemoryStore() });
  const workers = opts.workers ?? new Map<string, Worker>();
  const crew: Crew = createCrew({
    inbox,
    lead: "lead",
    ...(opts.max ? { max: opts.max } : {}),
    start: async (request) => {
      let run: Run | null = null;
      const w: Worker = {
        driver: scriptedDriver(),
        sends: [],
        closed: false,
        scope: () => run?.scope() ?? null,
      };
      workers.set(request.task.id, w);
      const h = await startWorkerRun(request, {
        inbox,
        driver: w.driver,
        engine: { send: async (_c, m) => void w.sends.push(m.text) },
        run: { wake: { quietMs: 5, maxWaitMs: 20 }, noticeMs: 5, tickMs: 0 },
      });
      run = h.run;
      return {
        stop: h.stop,
        close: async () => {
          await h.close();
          w.closed = true;
        },
      };
    },
  });
  const driver = scriptedDriver();
  const sends: { text: string; shown: string }[] = [];
  let run: Run | null = null;
  const source = inboxSource({
    inbox,
    reader: () => "lead",
    focus: () => run?.focus() ?? [],
    inline: () => ["chat"],
  });
  const tasks = crew.leadSource();
  run = createRun({
    reader: "lead",
    conversation: "lead-main",
    inbox,
    driver,
    source,
    chat: "chat",
    wake: { quietMs: 5, maxWaitMs: 20, classify: taskClassify() },
    noticeMs: 5,
    tickMs: 0,
    engine: {
      send: async (conversation, m) => {
        const now = new Date().toISOString();
        const blocks = [
          ...(await source.blocks({ conversation, now })),
          ...(await tasks.blocks({ conversation, now })),
        ];
        sends.push({
          text: m.text,
          shown: blocks.map((b) => b.text).join("\n"),
        });
      },
    },
  });
  const lead = run;
  const [, , post] = inboxTools(inbox);
  const [start, send, stop, list] = crew.leadTools();
  const [report] = crew.workerTools();
  const leadCall = (tool: InboxTool | undefined, args: object) =>
    invoke(tool as InboxTool, args, {
      scope: lead.scope() ?? { reader: "lead" },
    });
  const workerCall = (w: Worker, args: object) =>
    invoke(report as InboxTool, args, {
      scope: w.scope() ?? { reader: "nobody" },
    });
  const text = (body: string) =>
    inbox.append(
      "chat",
      { author: "p", body: { text: body } },
      { basis: null },
    );
  return {
    inbox,
    crew,
    lead,
    driver,
    sends,
    workers,
    tools: { post, start, send, stop, list },
    leadCall,
    workerCall,
    text,
  };
}

describe("crew", () => {
  test("the lead hands work off, relays a question, and tells the result", async () => {
    const r = rig();
    await r.inbox.saveStream(CHAT);
    await r.crew.start();
    await r.lead.start();

    await r.text("整理下周的行程");
    await until(() => r.lead.current()?.state === "active", "lead turn 1");
    const started = await r.leadCall(r.tools.start, {
      title: "行程",
      brief: "整理下周去青岛的行程",
    });
    expect(started.result).toMatchObject({ ok: true });
    const task = (started.result as { value: { id: string; ref: string } })
      .value;
    const w = r.workers.get(task.id) as Worker;
    await until(() => w.sends.length === 1, "worker turn 1");
    expect(w.sends[0]).toContain("整理下周去青岛的行程");
    expect(w.scope()).toMatchObject({
      reader: `worker:${task.id}`,
      stream: task.id,
    });
    await r.leadCall(r.tools.post, { text: "好，我让人去整理" });
    r.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => r.lead.current() === null, "lead idle");

    // Progress does not wake the lead, but shows in its task list.
    await r.workerCall(w, { status: "progress", text: "查到了机票" });
    await sleep(40);
    expect(r.sends).toHaveLength(1);
    expect((await r.crew.get(task.id))?.last).toBe("查到了机票");

    // A question wakes the lead; no reminder after it relays it to the person.
    await r.workerCall(w, { status: "question", text: "去几天？" });
    w.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => r.sends.length === 2, "lead turn 2");
    expect(r.sends[1]?.text).toContain(task.ref);
    expect(r.sends[1]?.shown).toContain("去几天？");
    expect(r.sends[1]?.shown).toContain("[question,");
    await r.leadCall(r.tools.post, { text: "去几天？" });
    r.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => r.lead.current() === null, "lead idle 2");
    await sleep(30);
    expect(r.sends).toHaveLength(2);
    expect(w.sends).toHaveLength(1);
    expect(w.closed).toBe(false);

    // The person answers; the lead passes it on; the worker goes on.
    await r.text("三天");
    await until(() => r.sends.length === 3, "lead turn 3");
    expect(r.sends[2]?.text).toContain("三天");
    expect(r.sends[2]?.shown).toContain("[question,");
    expect(
      (await r.leadCall(r.tools.send, { task: task.ref, text: "三天" })).result,
    ).toMatchObject({ ok: true });
    expect((await r.crew.get(task.id))?.status).toBe("running");
    // Nothing to say back to the person this time.
    await r.inbox.done("lead", "chat");
    r.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => w.sends.length === 2, "worker turn 2");
    expect(w.sends[1]).toContain("三天");

    // Done: the worker is released, the lead tells the person.
    await r.workerCall(w, {
      status: "done",
      text: "第一天栈桥，第二天崂山，第三天八大关",
    });
    w.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => w.closed, "worker released");
    await until(() => r.sends.length === 4, "lead turn 4");
    expect(r.sends[3]?.shown).toContain("崂山");
    expect(await r.crew.list()).toEqual([]);
    expect((await r.crew.list({ all: true }))[0]).toMatchObject({
      status: "done",
      title: "行程",
    });
    r.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await r.lead.close();
    await r.crew.close();
  });

  test("a message to a finished task reopens it: the worker comes back and reports again", async () => {
    const r = rig();
    await r.crew.start();
    const t = await r.crew.create({ title: "x", brief: "do x" });
    const first = r.workers.get(t.id) as Worker;
    await until(() => first.sends.length === 1, "turn 1");
    await r.workerCall(first, { status: "done", text: "did x" });
    first.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => first.closed, "released");
    expect((await r.crew.get(t.id))?.status).toBe("done");

    // The lead read the report; its follow-up reopens the task.
    await r.inbox.done("lead", t.id);
    const sent = await r.leadCall(r.tools.send, {
      task: t.ref,
      text: "also do y",
    });
    expect(sent.result).toMatchObject({ ok: true, value: { reopened: true } });
    expect(sent.text).toContain("Reopened");
    await until(() => r.workers.get(t.id) !== first, "a worker again");
    const again = r.workers.get(t.id) as Worker;
    await until(() => again.sends.length === 1, "reopened turn");
    expect(again.sends[0]).toContain("also do y");
    expect((await r.crew.get(t.id))?.status).toBe("running");
    expect((await r.crew.list()).map((x) => x.id)).toEqual([t.id]);

    await r.workerCall(again, { status: "done", text: "did y" });
    again.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => again.closed, "released again");
    expect(await r.crew.get(t.id)).toMatchObject({
      status: "done",
      last: "did y",
    });
    expect((await r.crew.timeline(t.id)).map((i) => i.kind)).toEqual([
      "brief",
      "done",
      "reopened",
      "done",
    ]);
    await r.crew.close();
  });

  test("a worker that stops without a report is reminded once, then failed", async () => {
    const r = rig();
    await r.crew.start();
    const t = await r.crew.create({ title: "x", brief: "do x" });
    const w = r.workers.get(t.id) as Worker;
    await until(() => w.sends.length === 1, "turn 1");
    w.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => w.sends.length === 2, "reminder");
    expect(w.sends[1]).toContain("without a report");
    w.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => w.closed, "released");
    expect(await r.crew.get(t.id)).toMatchObject({
      status: "failed",
      last: "the worker stopped without a report",
    });
    await r.crew.close();
  });

  test("at most max run; the rest queue; stop ends one and the next starts", async () => {
    const r = rig({ max: 1 });
    await r.crew.start();
    const a = await r.crew.create({ title: "a", brief: "do a" });
    const b = await r.crew.create({ title: "b", brief: "do b" });
    expect(a.status).toBe("running");
    expect(b.status).toBe("queued");
    expect(r.workers.has(b.id)).toBe(false);
    const wa = r.workers.get(a.id) as Worker;
    await until(() => wa.sends.length === 1, "a runs");
    await r.crew.stop(a.ref, "not needed");
    expect(wa.closed).toBe(true);
    expect((await r.crew.get(a.id))?.status).toBe("cancelled");
    await until(() => r.workers.has(b.id), "b starts");
    await r.crew.close();
  });

  test("after a restart unfinished tasks get a worker again", async () => {
    const inbox = createInbox({
      store: createMemoryStore(),
    });
    const first = rig({ inbox });
    await first.crew.start();
    const t = await first.crew.create({ title: "x", brief: "do x" });
    const done = await first.crew.create({ title: "y", brief: "do y" });
    const wy = first.workers.get(done.id) as Worker;
    await until(() => wy.sends.length === 1, "y runs");
    await first.workerCall(wy, { status: "done", text: "ok" });
    await first.crew.close();

    const second = rig({ inbox });
    await second.crew.start();
    expect([...second.workers.keys()]).toEqual([t.id]);
    const w = second.workers.get(t.id) as Worker;
    await until(() => w.sends.length === 1, "resumed");
    expect(w.sends[0]).toContain("interrupted");
    await second.crew.close();
  });

  test("after a restart a task still waiting stays waiting until every ask it waits on is over", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    const first = rig({ inbox });
    await first.crew.start();
    const t = await first.crew.create({ title: "x", brief: "do x" });
    const w1 = first.workers.get(t.id) as Worker;
    await until(() => w1.sends.length === 1, "runs");
    const mark = (data: Record<string, unknown>) =>
      inbox.append(
        t.id,
        { author: CREW.id, kind: "event", body: { text: "", data } },
        { basis: null },
      );
    await mark(taskWaiting("q1"));
    await mark(taskWaiting("q2"));
    await first.crew.close();

    const second = rig({ inbox });
    await second.crew.start();
    expect((await second.crew.get(t.id))?.status).toBe("waiting");
    const w = second.workers.get(t.id) as Worker;
    await mark(taskResumed("q1"));
    expect((await second.crew.get(t.id))?.status).toBe("waiting");
    // A turn that ends while still waiting is not reminded to report.
    await inbox.append(
      t.id,
      { author: "lead", body: { text: "how is it going?" } },
      { basis: null },
    );
    await until(() => w.sends.length === 1, "woken");
    w.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await sleep(60);
    expect(w.sends.length).toBe(1);
    await mark(taskResumed("q2"));
    expect((await second.crew.get(t.id))?.status).toBe("running");
    await second.crew.close();
  });

  test("only the lead manages tasks; only a task's worker reports on it", async () => {
    const r = rig();
    await r.crew.start();
    const t = await r.crew.create({ title: "x", brief: "do x" });
    const other = await invoke(
      r.tools.start as InboxTool,
      { title: "y", brief: "y" },
      { scope: { reader: "someone" } },
    );
    expect(other.result).toMatchObject({
      ok: false,
      error: { code: "denied" },
    });
    const forged = await invoke(
      r.crew.workerTools()[0] as InboxTool,
      { status: "done", text: "x" },
      { scope: { reader: "lead", stream: t.id } },
    );
    expect(forged.result).toMatchObject({
      ok: false,
      error: { code: "denied" },
    });
    expect(
      (
        await invoke(
          r.tools.list as InboxTool,
          {},
          { scope: { reader: "lead" } },
        )
      ).text,
    ).toContain("[running,");
    await r.crew.close();
  });

  test("the worker's context names its task and how to report", async () => {
    const r = rig();
    await r.crew.start();
    const t = await r.crew.create({ title: "x", brief: "do x" });
    const [b] = await r.crew
      .workerSource()
      .blocks({ conversation: `task:${t.id}`, now: new Date().toISOString() });
    expect(b).toMatchObject({
      id: "crew.task",
      delivery: "stable",
      ref: t.ref,
    });
    expect(b?.text).toContain("task_report");
    await r.crew.close();
  });
});
