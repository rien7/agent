import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createInbox,
  createMemoryStore,
  createSqliteStore,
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
  defaultCrewText,
  startWorkerRun,
  taskClassify,
  taskEndKey,
  taskResumed,
  taskStopped,
  taskWaiting,
} from "../src/crew.ts";
import {
  createRun,
  memoryRunStore,
  type Run,
  type RunStore,
} from "../src/index.ts";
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
/**
 * An inbox where what `data.task` says of a task waits to be written, for the
 * kinds held: by then its writer has decided on it.
 */
function gated(inbox: Inbox) {
  const held = new Set<string>();
  const waiting = new Map<string, () => void>();
  return {
    inbox: {
      ...inbox,
      append: async (...a: Parameters<Inbox["append"]>) => {
        const kind = a[1].body.data?.task as string;
        if (held.delete(kind))
          await new Promise<void>((go) => waiting.set(kind, go));
        return inbox.append(...a);
      },
    } satisfies Inbox,
    /** Hold the next entry of each kind. */
    hold: (...kinds: string[]) => {
      for (const k of kinds) held.add(k);
    },
    /** Let one be written, once it is about to be. */
    async release(kind: string) {
      await until(() => waiting.has(kind), `${kind} decided`);
      waiting.get(kind)?.();
      waiting.delete(kind);
    },
    ready: (kind: string) => until(() => waiting.has(kind), `${kind} decided`),
  };
}
const ENDS = ["done", "failed", "cancelled"];
/** The entries that end a task. */
const endsOf = async (inbox: Inbox, task: string) =>
  (await inbox.history(task, { limit: 200 }))
    .map((e) => e.data?.task as string)
    .filter((k) => ENDS.includes(k));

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
  opts: {
    max?: number;
    inbox?: Inbox;
    workers?: Map<string, Worker>;
    /** The workers' run store (one worker). */
    store?: RunStore;
    quote?: { max?: number; maxChars?: number };
    mountName?: (mount: string) => string;
    /** Awaited before a worker starts. */
    starting?: () => Promise<void> | undefined;
    /** Awaited around a worker's own stop and close. */
    ending?: (
      at: "before stop" | "after stop" | "close",
      w: Worker,
    ) => Promise<void> | undefined;
  } = {},
) {
  const inbox = opts.inbox ?? createInbox({ store: createMemoryStore() });
  const workers = opts.workers ?? new Map<string, Worker>();
  const crew: Crew = createCrew({
    inbox,
    lead: "lead",
    ...(opts.max ? { max: opts.max } : {}),
    ...(opts.quote ? { quote: opts.quote } : {}),
    ...(opts.mountName ? { mountName: opts.mountName } : {}),
    start: async (request) => {
      let run: Run | null = null;
      const w: Worker = {
        driver: scriptedDriver(),
        sends: [],
        closed: false,
        scope: () => run?.scope() ?? null,
      };
      workers.set(request.task.id, w);
      await opts.starting?.();
      const h = await startWorkerRun(request, {
        inbox,
        driver: w.driver,
        engine: { send: async (_c, m) => void w.sends.push(m.text) },
        ...(opts.store ? { store: opts.store } : {}),
        run: { wake: { quietMs: 5, maxWaitMs: 20 }, noticeMs: 5, tickMs: 0 },
      });
      run = h.run;
      return {
        stop: async () => {
          await opts.ending?.("before stop", w);
          await h.stop();
          await opts.ending?.("after stop", w);
        },
        close: async (o) => {
          await opts.ending?.("close", w);
          await h.close(o);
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
  const text = (body: string, attachments?: { name: string; uri: string }[]) =>
    inbox.append(
      "chat",
      {
        author: "p",
        body: { text: body, ...(attachments ? { attachments } : {}) },
      },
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

  test("stopped by someone else, the lead is told as of a failure; its own stop is no news to it", async () => {
    const r = rig();
    await r.crew.start();
    await r.lead.start();
    const entry = async (id: string) =>
      (await r.inbox.history(id, { limit: 50 })).at(-1);
    const stopped = async (id: string) =>
      (await r.crew.timeline(id)).filter((x) => x.kind === "stopped");
    const settled = () => r.lead.current() === null;

    // By a person: written by the crew, and it wakes the lead.
    const a = await r.crew.create({ title: "a", brief: "do a" });
    await r.crew.stop(a.id, "not needed", { by: "p" });
    expect(r.workers.get(a.id)?.closed).toBe(true);
    await until(() => r.sends.length === 1, "the lead is told");
    expect(r.sends[0]?.shown).toContain("stopped by p: not needed");
    expect(await entry(a.id)).toMatchObject({
      author: { id: CREW.id },
      kind: "event",
      data: { task: "cancelled", by: "p" },
    });
    expect(await stopped(a.id)).toMatchObject([{ by: "p" }]);
    await until(() => r.lead.current()?.state === "active", "its turn");

    // By the lead, with its tool: written by the lead.
    const b = await r.crew.create({ title: "b", brief: "do b" });
    const out = await r.leadCall(r.tools.stop, { task: b.ref, reason: "moot" });
    expect(out.result.ok).toBe(true);
    const own = await entry(b.id);
    expect(own).toMatchObject({
      author: { id: "lead" },
      text: "stopped: moot",
    });
    expect(own?.data).toEqual({ task: "cancelled" });
    expect(await stopped(b.id)).toMatchObject([{ by: "lead" }]);
    await r.inbox.seen("lead", a.id, (await entry(a.id))?.seq ?? 0);
    r.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(settled, "its end");
    await sleep(60);
    expect(r.sends).toHaveLength(1);

    // By nobody named: the host did, not the lead.
    const c = await r.crew.create({ title: "c", brief: "do c" });
    await r.crew.stop(c.id);
    await until(() => r.sends.length === 2, "told again");
    const last = await entry(c.id);
    expect(last).toMatchObject({ author: { id: CREW.id }, text: "stopped" });
    expect(last?.data).toEqual({ task: "cancelled" });
    expect(await stopped(c.id)).toMatchObject([{ by: CREW.id }]);
    await r.crew.close();
    await r.lead.close();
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
    // x has read its brief, so nothing but the interruption wakes it.
    await until(
      async () => (await inbox.cursor(t.worker, t.id)).seen > 0,
      "x runs",
    );
    await first.crew.close();

    const second = rig({ inbox });
    await second.crew.start();
    expect([...second.workers.keys()]).toEqual([t.id]);
    const w = second.workers.get(t.id) as Worker;
    await until(() => w.sends.length === 1, "resumed");
    expect(w.sends[0]).toContain(defaultCrewText.resume);
    await second.crew.close();
  });

  test("after a restart a worker whose resend is still to come is not told it was interrupted", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    const store = memoryRunStore();
    const first = rig({ inbox, store });
    await first.crew.start();
    const t = await first.crew.create({ title: "x", brief: "do x" });
    const w = first.workers.get(t.id) as Worker;
    await until(
      async () => (await inbox.cursor(t.worker, t.id)).seen > 0,
      "x runs",
    );
    w.driver.emit({
      kind: "turn_ended",
      outcome: "failed",
      failure: "overloaded",
    });
    await until(() => store.record?.turn === null, "its end kept");
    await first.crew.close();

    const second = rig({ inbox, store });
    await second.crew.start();
    expect([...second.workers.keys()]).toEqual([t.id]);
    // It goes on by itself, so the record has only the brief.
    expect((await second.crew.timeline(t.id)).map((i) => i.kind)).toEqual([
      "brief",
    ]);
    expect(store.record?.next?.turn).toMatchObject({ attempt: 2 });
    await second.crew.close();
  });

  test("cancelled with a resend a restart brought back: it never goes, not when the task is reopened either", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    const store = memoryRunStore();
    const first = rig({ inbox, store });
    await first.crew.start();
    const t = await first.crew.create({ title: "x", brief: "do x" });
    const w = first.workers.get(t.id) as Worker;
    await until(
      async () => (await inbox.cursor(t.worker, t.id)).seen > 0,
      "x runs",
    );
    w.driver.emit({
      kind: "turn_ended",
      outcome: "failed",
      failure: "overloaded",
    });
    await until(() => store.record?.turn === null, "its end kept");
    await first.crew.close();
    // A restart keeps it. Due soon.
    const next = store.record?.next;
    if (!next) throw new Error("nothing to come");
    next.at = Date.now() + 60;

    const second = rig({ inbox, store });
    await second.crew.start();
    await second.crew.stop(t.id, "moot", { by: "p" });
    await sleep(120);
    expect(second.workers.get(t.id)?.sends).toEqual([]);
    expect(store.record).toMatchObject({ turn: null });
    expect(store.record).not.toHaveProperty("next");
    // Reopened, it works on what it is told now.
    await second.crew.send(t.id, "do y");
    const again = second.workers.get(t.id) as Worker;
    await until(() => again.sends.length > 0, "the new turn");
    expect(again.sends[0]).toContain("do y");
    await sleep(60);
    expect(again.sends).toHaveLength(1);
    await second.crew.close();
  });

  test("cancelled in the middle of a turn, that turn is not sent again when the task is reopened", async () => {
    const store = memoryRunStore();
    const r = rig({ store });
    await r.crew.start();
    const t = await r.crew.create({ title: "x", brief: "do x" });
    await until(
      async () => (await r.inbox.cursor(t.worker, t.id)).seen > 0,
      "x runs",
    );
    await r.crew.stop(t.id, "moot", { by: "p" });
    await r.crew.send(t.id, "do y");
    const again = r.workers.get(t.id) as Worker;
    await until(() => again.sends.length > 0, "the new turn");
    expect(again.sends[0]).toContain("do y");
    expect(store.record?.turn?.attempt).toBe(1);
    await r.crew.close();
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

describe("what people said goes with the work as written", () => {
  const startTurn = async (r: ReturnType<typeof rig>, n: number) =>
    until(
      () => r.lead.current()?.state === "active" && r.sends.length === n,
      `lead turn ${n}`,
    );
  const briefOf = async (r: ReturnType<typeof rig>, task: string) =>
    (await r.inbox.history(task, { limit: 1 }))[0];

  test("task_start gives the worker this turn's messages and their files; task_send only what it lacks", async () => {
    const r = rig();
    await r.inbox.saveStream(CHAT);
    await r.crew.start();
    await r.lead.start();

    await r.text("把这份表按月汇总\n只要 2026 年", [
      { name: "sales.csv", uri: "/tmp/sales.csv" },
    ]);
    await startTurn(r, 1);
    expect(r.lead.scope()?.read).toEqual([{ stream: "chat", from: 1, to: 1 }]);
    const started = await r.leadCall(r.tools.start, {
      title: "汇总",
      brief: "按月汇总销售表",
    });
    expect(started.result).toMatchObject({ ok: true });
    expect((started.result as { text: string }).text).toContain(
      "1 entry of inbox:stream/chat went with it as written",
    );
    const task = (started.result as { value: { id: string; ref: string } })
      .value;
    const brief = await briefOf(r, task.id);
    expect(brief?.text).toContain("按月汇总销售表");
    expect(brief?.text).toContain("P: 把这份表按月汇总\n  只要 2026 年");
    expect(brief?.attachments).toEqual([
      { name: "sales.csv", uri: "/tmp/sales.csv" },
    ]);
    expect(brief?.data).toMatchObject({
      origin: "chat",
      quoted: { stream: "chat", seqs: [1] },
    });
    const w = r.workers.get(task.id) as Worker;
    await until(() => w.sends.length === 1, "worker turn 1");
    expect(w.sends[0]).toContain("把这份表按月汇总");
    expect(w.sends[0]).toContain("只要 2026 年");
    expect(w.sends[0]).toContain("sales.csv");

    // Same turn: the task already has those words, so an instruction goes alone.
    const sent = await r.leadCall(r.tools.send, {
      task: task.ref,
      text: "先看一月",
    });
    expect((sent.result as { text: string }).text).toBe("Sent.");
    await r.leadCall(r.tools.post, { text: "好" });
    r.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => r.lead.current() === null, "lead idle");

    // A new message is quoted with the next instruction.
    await r.text("还要按地区拆开");
    await startTurn(r, 2);
    await r.leadCall(r.tools.send, { task: task.ref, text: "加上地区" });
    const last = (await r.inbox.history(task.id, { before: 99, limit: 1 }))[0];
    expect(last?.text).toContain("加上地区");
    expect(last?.text).toContain("P: 还要按地区拆开");
    expect(last?.data).toMatchObject({ quoted: { stream: "chat", seqs: [3] } });
    r.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await r.lead.close();
    await r.crew.close();
  });

  test("a message steered in during the turn counts as read in it", async () => {
    const r = rig();
    await r.inbox.saveStream(CHAT);
    await r.crew.start();
    await r.lead.start();
    await r.text("查一下航班");
    await startTurn(r, 1);
    await r.text("要早上的");
    await until(() => r.driver.steered.length === 1, "steered");
    expect(r.lead.scope()?.read).toEqual([{ stream: "chat", from: 1, to: 2 }]);
    const started = await r.leadCall(r.tools.start, {
      title: "航班",
      brief: "查航班",
    });
    const task = (started.result as { value: { id: string } }).value;
    const brief = await briefOf(r, task.id);
    expect(brief?.text).toContain("P: 查一下航班");
    expect(brief?.text).toContain("P: 要早上的");
    r.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await r.lead.close();
    await r.crew.close();
  });

  test("from picks entries, [] gives none, and what is not there is refused", async () => {
    const r = rig();
    await r.inbox.saveStream(CHAT);
    await r.crew.start();
    await r.lead.start();
    await r.text("旧的要求");
    await r.inbox.append(
      "chat",
      { author: "lead", body: { text: "收到" } },
      { basis: null },
    );
    await r.text("撤回这条");
    await r.inbox.append(
      "chat",
      { author: "p", kind: "retract", target: 3, body: { text: "" } },
      { basis: null },
    );
    await r.text("新的要求");
    await startTurn(r, 1);

    const none = await r.leadCall(r.tools.start, {
      title: "a",
      brief: "做 a",
      from: [],
    });
    const a = (none.result as { value: { id: string } }).value;
    expect((await briefOf(r, a.id))?.text).toBe("做 a");

    const picked = await r.leadCall(r.tools.start, {
      title: "b",
      brief: "做 b",
      from: [2, 1],
    });
    const b = (picked.result as { value: { id: string } }).value;
    const bb = await briefOf(r, b.id);
    expect(bb?.text).toContain("P: 旧的要求");
    expect(bb?.text).toContain(": 收到");
    expect(bb?.text).not.toContain("新的要求");
    expect(bb?.data).toMatchObject({ quoted: { seqs: [1, 2] } });

    for (const from of [[99], [3]]) {
      const bad = await r.leadCall(r.tools.start, {
        title: "c",
        brief: "做 c",
        from,
      });
      expect(bad.result).toMatchObject({
        ok: false,
        error: { code: "invalid_input" },
      });
    }
    expect(await r.crew.list()).toHaveLength(2);
    r.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await r.lead.close();
    await r.crew.close();
  });

  test("the newest entries within the limits go; one too long alone is cut", async () => {
    const r = rig({ quote: { max: 2, maxChars: 10 } });
    await r.inbox.saveStream(CHAT);
    await r.crew.start();
    for (const t of ["一", "二", "三"]) await r.text(t);
    await r.text("0123456789abcdef");
    const many = await r.crew.create({
      title: "x",
      brief: "x",
      origin: "chat",
      quote: { stream: "chat", seqs: [1, 2, 3] },
    });
    const m = await briefOf(r, many.id);
    expect(m?.data).toMatchObject({ quoted: { seqs: [2, 3] } });
    expect(m?.text).toContain("(1 earlier left out)");
    const long = await r.crew.create({
      title: "y",
      brief: "y",
      quote: { stream: "chat", seqs: [3, 4] },
    });
    const l = await briefOf(r, long.id);
    expect(l?.data).toMatchObject({ quoted: { seqs: [4] } });
    expect(l?.text).toContain("0123456789…");
    await expect(
      r.crew.create({
        title: "z",
        brief: "z",
        quote: { stream: "nope", seqs: [1] },
      }),
    ).rejects.toThrow("no stream nope");
    await r.inbox.saveStream({
      ...CHAT,
      id: "other",
      members: [CHAT.members[0] as Stream["members"][0]],
    });
    await expect(
      r.crew.create({
        title: "z",
        brief: "z",
        quote: { stream: "other", seqs: [1] },
      }),
    ).rejects.toThrow("not in other");
    await r.crew.close();
  });
});

describe("a round of a task ends once", () => {
  /** A crew with one task, its worker in its first turn. */
  async function one(inbox = createInbox({ store: createMemoryStore() })) {
    const g = gated(inbox);
    const r = rig({ inbox: g.inbox });
    await r.crew.start();
    const t = await r.crew.create({ title: "x", brief: "do x" });
    const w = r.workers.get(t.id) as Worker;
    await until(() => w.sends.length === 1, "turn 1");
    const status = async () => (await r.crew.get(t.id))?.status;
    const kinds = async () => (await r.crew.timeline(t.id)).map((i) => i.kind);
    return { ...r, g, t, w, status, kinds };
  }

  for (const first of ["cancelled", "done"] as const)
    test(`task_stop and done at once, ${first} written first`, async () => {
      const r = await one();
      r.g.hold("done", "cancelled");
      const done = r.workerCall(r.w, { status: "done", text: "did x" });
      const stop = r.leadCall(r.tools.stop, { task: r.t.ref, reason: "moot" });
      // Both have looked at the same task: running.
      await r.g.ready("done");
      await r.g.ready("cancelled");
      await r.g.release(first);
      await (first === "done" ? done : stop);
      await r.g.release(first === "done" ? "cancelled" : "done");
      const [told, stopped] = await Promise.all([done, stop]);

      expect(await endsOf(r.inbox, r.t.id)).toEqual([first]);
      expect(await r.status()).toBe(first);
      expect(stopped.result).toMatchObject({ ok: true });
      if (first === "cancelled") {
        expect(told.result).toMatchObject({
          ok: false,
          error: { code: "conflict" },
        });
        expect(told.text).toContain("was stopped");
        expect(stopped.text).toBe("Stopped.");
        expect(r.w.closed).toBe(true);
      } else {
        expect(told.result).toMatchObject({ ok: true });
        expect(stopped.text).toContain("is done");
        // Its worker goes as it does after any report.
        r.w.driver.emit({ kind: "turn_ended", outcome: "completed" });
        await until(() => r.w.closed, "released");
      }
      await r.crew.close();
    });

  for (const first of ["cancelled", "failed"] as const)
    test(`a stop and the crew's own failure at once, ${first} written first`, async () => {
      const r = await one();
      r.w.driver.emit({ kind: "turn_ended", outcome: "completed" });
      await until(() => r.w.sends.length === 2, "reminded");
      r.g.hold("failed", "cancelled");
      const stop = r.crew.stop(r.t.id, "moot", { by: "p" });
      await r.g.ready("cancelled");
      r.w.driver.emit({ kind: "turn_ended", outcome: "completed" });
      await r.g.ready("failed");
      await r.g.release(first);
      await until(
        async () => (await endsOf(r.inbox, r.t.id)).length === 1,
        "the first",
      );
      await r.g.release(first === "failed" ? "cancelled" : "failed");
      expect(await stop).toBe(first === "cancelled");
      await until(() => r.w.closed, "released");
      expect(await endsOf(r.inbox, r.t.id)).toEqual([first]);
      expect(await r.status()).toBe(first);
      await r.crew.close();
    });

  test("reopened, it can end again; a stop meant for the round before does not end it", async () => {
    const r = await one();
    r.g.hold("cancelled");
    const stale = r.crew.stop(r.t.id, "moot", { by: "p" });
    await r.g.ready("cancelled");
    await r.workerCall(r.w, { status: "done", text: "did x" });
    r.w.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => r.w.closed, "released");
    await r.inbox.done("lead", r.t.id);
    await r.crew.send(r.t.id, "do y");
    const again = r.workers.get(r.t.id) as Worker;
    await until(() => again.sends.length === 1, "reopened");
    await r.g.release("cancelled");
    expect(await stale).toBe(false);
    expect(await r.status()).toBe("running");
    expect(again.closed).toBe(false);

    // The same words end it that ended the round before.
    const done = await r.workerCall(again, { status: "done", text: "did x" });
    expect(done.result).toMatchObject({ ok: true });
    again.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => again.closed, "released again");
    await r.inbox.done("lead", r.t.id);
    await r.crew.send(r.t.id, "do z");
    expect(await r.crew.stop(r.t.id, "moot", { by: "p" })).toBe(true);
    expect(await r.crew.stop(r.t.id, "moot", { by: "p" })).toBe(false);
    expect(await r.kinds()).toEqual([
      "brief",
      "done",
      "reopened",
      "done",
      "reopened",
      "stopped",
    ]);
    await r.crew.close();
  });

  test("reopened twice at once, it is one round", async () => {
    const r = await one();
    await r.crew.stop(r.t.id);
    const both = await Promise.all([
      r.crew.send(r.t.id, "do y"),
      r.crew.send(r.t.id, "do z"),
    ]);
    const seqs = both.map((x) => (x.status === "held" ? 0 : x.entry.seq));
    expect((await r.kinds()).slice(-2)).toEqual(["reopened", "reopened"]);
    expect(await taskEndKey(r.inbox, r.t.id)).toBe(`end:${Math.min(...seqs)}`);
    await r.crew.close();
  });

  test("progress on its way when the task was stopped does not undo the stop", async () => {
    const r = await one();
    r.g.hold("progress");
    const late = r.workerCall(r.w, { status: "progress", text: "halfway" });
    await r.g.ready("progress");
    expect(await r.crew.stop(r.t.id, "moot", { by: "p" })).toBe(true);
    await r.g.release("progress");
    await late;
    expect(await r.kinds()).toEqual(["brief", "stopped", "progress"]);
    expect(await r.crew.get(r.t.id)).toMatchObject({
      status: "cancelled",
      last: "stopped by p: moot",
    });
    expect(await r.crew.list()).toEqual([]);
    await r.crew.close();
  });

  test("stopped while its worker is about to start: it does not stay", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    let looks = 0;
    let queued = "";
    let go = () => {};
    const gate = new Promise<void>((x) => {
      go = x;
    });
    const r = rig({
      max: 1,
      inbox: {
        ...inbox,
        stream: async (id) => {
          // Its launch has seen it open, and does not listen to it yet.
          if (id === queued && ++looks === 2) await gate;
          return inbox.stream(id);
        },
      },
    });
    await r.crew.start();
    const a = await r.crew.create({ title: "a", brief: "do a" });
    const b = await r.crew.create({ title: "b", brief: "do b" });
    queued = b.id;
    const next = r.crew.stop(a.id);
    await until(() => looks === 2, "b about to start");
    expect(await r.crew.stop(b.id, "moot")).toBe(true);
    go();
    await next;
    expect(r.workers.get(b.id)?.closed).toBe(true);
    expect(await endsOf(inbox, b.id)).toEqual(["cancelled"]);
    await r.crew.close();
  });

  test("it holds across a restart", async () => {
    const dir = mkdtempSync(join(tmpdir(), "crew-end-"));
    const open = () => {
      const db = new Database(join(dir, "inbox.db"));
      return { db, inbox: createInbox({ store: createSqliteStore({ db }) }) };
    };
    try {
      const before = open();
      const r = await one(before.inbox);
      // Someone decides to stop it; the process goes before that is written.
      const key = await taskEndKey(r.inbox, r.t.id);
      await r.workerCall(r.w, { status: "done", text: "did x" });
      await r.crew.close();
      before.db.close();

      const after = open();
      const second = rig({ inbox: after.inbox });
      await second.crew.start();
      const stop = () =>
        after.inbox.append(
          r.t.id,
          {
            author: CREW.id,
            kind: "event",
            body: { text: "stopped", data: taskStopped("p") },
            key,
          },
          { basis: null },
        );
      await expect(stop()).rejects.toMatchObject({
        code: "conflict",
        entry: { body: { data: { task: "done" } } },
      });
      expect(await second.crew.stop(r.t.id)).toBe(false);
      expect(await endsOf(after.inbox, r.t.id)).toEqual(["done"]);

      await after.inbox.done("lead", r.t.id);
      await second.crew.send(r.t.id, "do y");
      await expect(stop()).rejects.toMatchObject({ code: "conflict" });
      expect((await second.crew.get(r.t.id))?.status).toBe("running");
      expect(await second.crew.stop(r.t.id)).toBe(true);
      await second.crew.close();
      after.db.close();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test("a record from before, its ends without a key, reads as it did and can go on", async () => {
    const r = await one();
    const old = (task: string, author = r.t.worker) =>
      r.inbox.append(
        r.t.id,
        { author, kind: "event", body: { text: task, data: { task } } },
        { basis: null },
      );
    await old("done");
    expect(await r.status()).toBe("done");
    await old("progress");
    expect(await r.status()).toBe("running");
    await old("done");
    await old("cancelled", "lead");
    expect(await r.status()).toBe("cancelled");
    expect(await r.crew.stop(r.t.id)).toBe(false);
    await r.inbox.done("lead", r.t.id);
    await r.crew.send(r.t.id, "do y");
    expect(await r.status()).toBe("running");
    expect(await r.crew.stop(r.t.id)).toBe(true);
    await r.crew.close();
  });
});

describe("reopened while its worker is still being released", () => {
  for (const at of ["before stop", "after stop", "close"] as const)
    for (const end of at === "close"
      ? (["stopped", "done"] as const)
      : (["stopped"] as const))
      test(`${end}, held at ${at}: a worker takes the new round once the old one is gone`, async () => {
        const store = memoryRunStore();
        let release = () => {};
        const gate = new Promise<void>((go) => {
          release = go;
        });
        let old: Worker | undefined;
        let holding = false;
        const r = rig({
          store,
          ending: (now, w) => {
            if (now !== at || w !== old) return;
            holding = true;
            return gate;
          },
        });
        await r.crew.start();
        const t = await r.crew.create({ title: "x", brief: "do x" });
        const first = r.workers.get(t.id) as Worker;
        old = first;
        await until(() => first.sends.length === 1, "turn 1");
        await until(
          async () => (await r.inbox.cursor(t.worker, t.id)).seen > 0,
          "the brief read",
        );
        let stopped: Promise<boolean> | undefined;
        if (end === "stopped") stopped = r.crew.stop(t.id, "moot", { by: "p" });
        else {
          await r.workerCall(first, { status: "done", text: "did x" });
          first.driver.emit({ kind: "turn_ended", outcome: "completed" });
        }
        await until(() => holding, "being released");
        await r.inbox.done("lead", t.id);
        await r.crew.send(t.id, "do y");
        // Time enough for the old one to take the message, where it still can.
        await sleep(60);
        // Never two at once on one task.
        expect(r.workers.get(t.id)).toBe(first);
        // The old one has read it: the reopening is the last entry.
        const st = await r.inbox.stream(t.id);
        expect((await r.inbox.cursor(t.worker, t.id)).seen).toBe(st?.seq ?? 0);
        release();
        if (stopped) expect(await stopped).toBe(true);
        await until(() => r.workers.get(t.id) !== first, "a worker again");
        expect(first.closed).toBe(true);
        const again = r.workers.get(t.id) as Worker;
        await until(() => again.sends.length === 1, "its turn");
        expect(store.record?.turn?.attempt).toBe(1);
        // Also when the old one had read it; what that was at does not come back.
        expect(again.sends[0]).toContain("do y");
        // Told what happened: reopened, not a restart.
        expect(again.sends[0]).toContain(defaultCrewText.reopened);
        expect(again.sends[0]).not.toContain(defaultCrewText.resume);
        expect((await r.crew.timeline(t.id)).at(-1)?.kind).toBe("restarted");
        expect(again.sends[0]).not.toContain("do x");
        await sleep(60);
        expect(again.sends).toHaveLength(1);
        expect(r.workers.get(t.id)).toBe(again);
        expect((await r.crew.get(t.id))?.status).toBe("running");
        expect(
          (await r.workerCall(again, { status: "done", text: "did y" })).result,
        ).toMatchObject({ ok: true });
        again.driver.emit({ kind: "turn_ended", outcome: "completed" });
        await until(() => again.closed, "released");
        expect(await endsOf(r.inbox, t.id)).toEqual([
          end === "stopped" ? "cancelled" : "done",
          "done",
        ]);
        await r.crew.close();
      });

  test("stopped again while its next worker starts: that one goes too, and nothing waits on itself", async () => {
    let started = 0;
    let go = () => {};
    const gate = new Promise<void>((x) => {
      go = x;
    });
    let release = () => {};
    const stopping = new Promise<void>((x) => {
      release = x;
    });
    let holding = false;
    const r = rig({
      starting: () => (++started === 2 ? gate : undefined),
      ending: (now) => {
        if (now !== "after stop" || holding) return;
        holding = true;
        return stopping;
      },
    });
    await r.crew.start();
    const t = await r.crew.create({ title: "x", brief: "do x" });
    const first = r.crew.stop(t.id, "one", { by: "p" });
    await until(() => holding, "being stopped");
    await r.crew.send(t.id, "do y");
    release();
    await until(() => started === 2, "the next one starts");
    const second = r.crew.stop(t.id, "two", { by: "p" });
    await until(
      async () => (await endsOf(r.inbox, t.id)).length === 2,
      "stopped again",
    );
    go();
    const both = Promise.all([first, second]);
    expect(await Promise.race([both, sleep(1_000)])).toEqual([true, true]);
    expect(r.workers.get(t.id)?.closed).toBe(true);
    expect((await r.crew.get(t.id))?.status).toBe("cancelled");
    // Nothing is left behind that keeps it from being taken up again.
    await r.crew.send(t.id, "do z");
    expect(started).toBe(3);
    await r.crew.close();
  });

  test("stopped and reopened while its worker fails to start: another one is started", async () => {
    let started = 0;
    let fail = () => {};
    const broken = new Promise<void>((_, no) => {
      fail = () => no(new Error("no room"));
    });
    const r = rig({
      starting: () => (++started === 1 ? broken : undefined),
    });
    await r.crew.start();
    const created = r.crew.create({ title: "x", brief: "do x" });
    await until(() => started === 1, "it starts");
    const [t] = await r.crew.list();
    if (!t) throw new Error("no task");
    const stop = r.crew.stop(t.id, "moot", { by: "p" });
    await until(
      async () => (await endsOf(r.inbox, t.id)).length === 1,
      "stopped",
    );
    await r.crew.send(t.id, "do y");
    fail();
    expect(await stop).toBe(true);
    await created;
    const w = () => r.workers.get(t.id);
    await until(() => w()?.sends.length === 1, "a worker again");
    expect(w()?.sends[0]).toContain("do y");
    // The old start's failure is not the new round's.
    expect(await endsOf(r.inbox, t.id)).toEqual(["cancelled"]);
    expect(started).toBe(2);
    await r.crew.close();
  });
});

describe("someone else tells a worker something (send with `by`)", () => {
  async function working() {
    const r = rig();
    await r.inbox.saveStream(CHAT);
    await r.crew.start();
    await r.lead.start();
    const t = await r.crew.create({
      title: "x",
      brief: "do x",
      origin: "chat",
    });
    const w = r.workers.get(t.id) as Worker;
    await until(() => w.sends.length === 1, "worker turn 1");
    const listed = async () =>
      (
        await r.crew.leadSource().blocks({
          conversation: "lead-main",
          now: new Date().toISOString(),
        })
      )[0]?.text ?? "";
    const close = async () => {
      await r.lead.close();
      await r.crew.close();
    };
    return { ...r, t, w, listed, close };
  }

  test("it reaches the worker in their name and words and wakes it; the lead is not woken, and its list shows it", async () => {
    const r = await working();
    const sent = await r.crew.send(r.t.id, "use the blue one\nnot the red", {
      by: "p",
    });
    expect(sent.status).toBe("added");
    // Steered into the turn that runs, as the lead's would be.
    await until(() => r.w.driver.steered.length === 1, "steered");
    const read = r.w.driver.steered[0];
    expect(read).toContain("From P:");
    expect(read).toContain("use the blue one");

    const e = (await r.inbox.history(r.t.id, { limit: 20 })).at(-1);
    expect(e).toMatchObject({
      author: { id: CREW.id },
      kind: "message",
      mentions: [r.t.worker],
      data: { by: "p", said: "use the blue one\nnot the red" },
    });
    expect((await r.crew.timeline(r.t.id)).at(-1)).toMatchObject({
      kind: "instruction",
      by: "p",
      text: "use the blue one\nnot the red",
    });
    await sleep(40);
    expect(r.sends).toHaveLength(0);
    expect(await r.listed()).toContain(
      "told by P: use the blue one not the red",
    );
    expect((await r.crew.get(r.t.id))?.told).toEqual([
      {
        seq: e?.seq as number,
        by: { id: "p", name: "P" },
        text: "use the blue one\nnot the red",
      },
    ]);
    await r.close();
  });

  test("an idle worker is woken by it; what it asked the lead stays the lead's to answer", async () => {
    const r = await working();
    await r.workerCall(r.w, { status: "question", text: "which?" });
    r.w.driver.emit({ kind: "turn_ended", outcome: "completed" });
    expect((await r.crew.get(r.t.id))?.status).toBe("question");
    await r.crew.send(r.t.id, "go on", { by: "p" });
    await until(() => r.w.sends.length === 2, "woken");
    expect(r.w.sends[1]).toContain("From P:");
    expect((await r.crew.get(r.t.id))?.status).toBe("question");
    expect(await r.listed()).toContain("asks: which?");
    await r.close();
  });

  test("someone the origin does not know is named by id; no such task is said", async () => {
    const r = await working();
    await r.crew.send(r.t.id, "hi", { by: "q" });
    expect((await r.inbox.history(r.t.id, { limit: 20 })).at(-1)?.text).toBe(
      "From q:\nhi",
    );
    await expect(r.crew.send("nope", "hi", { by: "q" })).rejects.toThrow(
      "no task",
    );
    await r.close();
  });

  test("never held by default; with `basis`, held with what is newer, and nothing is written", async () => {
    const r = await working();
    const seen = (await r.crew.timeline(r.t.id)).at(-1)?.seq as number;
    await r.workerCall(r.w, { status: "progress", text: "halfway" });
    // Progress changes nothing for who writes.
    expect(
      (await r.crew.send(r.t.id, "one", { by: "p", basis: seen })).status,
    ).toBe("added");
    await until(() => r.w.driver.steered.length === 1, "read");
    await r.workerCall(r.w, { status: "question", text: "which?" });
    const before = (await r.inbox.history(r.t.id, { limit: 50 })).length;
    const held = await r.crew.send(r.t.id, "two", { by: "p", basis: seen });
    expect(held.status).toBe("held");
    expect(
      held.status === "held" ? held.entries.map((e) => e.text) : [],
    ).toEqual(["which?"]);
    expect((await r.inbox.history(r.t.id, { limit: 50 })).length).toBe(before);
    // Another's words are newer too, one's own are not.
    expect(
      await r.crew.send(r.t.id, "three", { by: "q", basis: seen }),
    ).toMatchObject({
      status: "held",
      entries: [{ text: "From P:\none" }, { text: "which?" }],
    });
    expect((await r.crew.send(r.t.id, "two", { by: "p" })).status).toBe(
      "added",
    );
    await r.close();
  });

  test("the lead's next message is held by it, and says what was said", async () => {
    const r = await working();
    await r.crew.send(r.t.id, "use blue", { by: "p" });
    const sent = await r.leadCall(r.tools.send, {
      task: r.t.ref,
      text: "use red",
    });
    expect(sent.result).toMatchObject({
      ok: false,
      error: { code: "held", details: { entries: ["From P:\nuse blue"] } },
    });
    expect(
      (await r.leadCall(r.tools.send, { task: r.t.ref, text: "blue, then" }))
        .result.ok,
    ).toBe(true);
    // It knows of it now.
    expect((await r.crew.get(r.t.id))?.told).toBeUndefined();
    await r.close();
  });

  test("to a finished task, it reopens it in their name", async () => {
    const r = await working();
    await r.workerCall(r.w, { status: "done", text: "did" });
    r.w.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => r.w.closed, "released");
    await r.crew.send(r.t.id, "once more", { by: "p" });
    await until(() => r.workers.get(r.t.id) !== r.w, "a worker again");
    const again = r.workers.get(r.t.id) as Worker;
    await until(() => again.sends.length === 1, "its turn");
    expect(again.sends[0]).toContain("From P:");
    expect(again.sends[0]).toContain("once more");
    expect((await r.crew.timeline(r.t.id)).at(-1)).toMatchObject({
      kind: "reopened",
      by: "p",
      text: "once more",
    });
    expect((await r.crew.get(r.t.id))?.status).toBe("running");
    await r.close();
  });

  test("what it quotes goes with it; the call from before, and `by` the lead, are the lead's", async () => {
    const r = await working();
    await r.text("the attached", [{ name: "a.png", uri: "file:///a.png" }]);
    const quote = { stream: "chat", seqs: [1] };
    await r.crew.send(r.t.id, "see this", { by: "p", quote });
    await r.inbox.done("lead", r.t.id);
    await r.crew.send(r.t.id, "as before", quote);
    await r.crew.send(r.t.id, "mine", { by: "lead" });
    const all = (await r.inbox.history(r.t.id, { limit: 20 })).slice(-3);
    expect(all.map((e) => e.author.id)).toEqual([CREW.id, "lead", "lead"]);
    for (const e of all.slice(0, 2)) {
      expect(e.text).toContain("the attached");
      expect(e.attachments).toHaveLength(1);
    }
    expect(all[2]).toMatchObject({ text: "mine" });
    expect(all[2]?.data).toBeUndefined();
    expect((await r.crew.timeline(r.t.id)).at(-3)).toMatchObject({
      text: "see this",
      quoted: quote,
    });
    await r.close();
  });

  test("the lead is woken by it where the host wants that", () => {
    const item = (data: Record<string, unknown>) =>
      ({
        kind: "task",
        unread: 1,
        waitingUnread: 0,
        waiting: 0,
        latest: { data },
      }) as never;
    const never = () => "never" as const;
    const told = { by: "p", said: "x" };
    expect(taskClassify(never)(item(told))).toBe("never");
    expect(taskClassify(never, ["instruction"])(item(told))).toBe("person");
    const asked = { task: "question", ...taskWaiting("q") };
    expect(taskClassify(never)(item(asked))).toBe("never");
    expect(taskClassify(never)(item({ task: "question" }))).toBe("person");
    expect(taskClassify(never, ["asked"])(item(asked))).toBe("person");
    expect(
      taskClassify(never, ["answered"])(item({ ...told, answers: ["q"] })),
    ).toBe("person");
  });
});

describe("what a task is filed under", () => {
  test("it is kept in the task's record, shown in the list, and a list can be of one", async () => {
    const r = rig({ mountName: (m) => (m === "m1" ? "north" : m) });
    await r.inbox.saveStream(CHAT);
    await r.crew.start();
    const events: (string | undefined)[] = [];
    r.crew.on((e) => {
      if (e.kind === "task") events.push(e.task.mount);
    });
    const as = (tool: InboxTool | undefined, args: object, mount?: string) =>
      invoke(tool as InboxTool, args, {
        scope: { reader: "lead", ...(mount ? { mount } : {}) } as {
          reader: string;
        },
      });
    const a = await as(r.tools.start, { title: "a", brief: "do a" }, "m1");
    expect(a.result).toMatchObject({ value: { mount: "m1" } });
    const b = await r.crew.create({ title: "b", brief: "do b", mount: "m2" });
    const c = await r.crew.create({ title: "c", brief: "do c" });
    expect(b.mount).toBe("m2");
    expect(c.mount).toBeUndefined();
    expect(events).toContain("m1");
    expect(events).toContain("m2");

    const all = await as(r.tools.list, {});
    expect(all.text).toMatch(/\] \(north\) a/);
    expect(all.text).toMatch(/\] \(m2\) b/);
    expect(all.text).toMatch(/\] c/);
    const one = await as(r.tools.list, {}, "m2");
    expect(one.result).toMatchObject({ value: [{ title: "b" }] });

    // A crew that starts on the same inbox reads it.
    const again = rig({ inbox: r.inbox });
    expect(
      (await again.crew.list({ all: true })).map((t) => [t.title, t.mount]),
    ).toEqual(
      expect.arrayContaining([
        ["a", "m1"],
        ["b", "m2"],
        ["c", undefined],
      ]),
    );
    await r.crew.close();
  });
});

describe("a lead with several runs", () => {
  test("a task is of the run that started it: known at once and after a restart, and what each says there is told apart", async () => {
    const r = rig();
    await r.inbox.saveStream(CHAT);
    const own: Stream = { ...CHAT, id: "own" };
    await r.inbox.saveStream(own);
    await r.crew.start();
    // Whose it is is known by the first thing that is said of it.
    const heard: (string | null | undefined)[] = [];
    r.inbox.on((e) => {
      if (e.kind === "appended") heard.push(r.crew.runOf(e.stream));
    });
    const t = await r.crew.create({ title: "t", brief: "do", run: "x" });
    const m = await r.crew.create({ title: "m", brief: "do" });
    expect([t.run, m.run]).toEqual(["x", undefined]);
    expect(heard.slice(0, 1)).toEqual(["x"]);
    const at = async (id: string) => {
      const st = await r.inbox.stream(id);
      if (!st) throw new Error("no stream");
      return st;
    };
    expect(r.crew.runOf(await at(m.id))).toBeNull();
    expect(r.crew.runOf(own)).toBeUndefined();

    const now = new Date().toISOString();
    const shown = async (run?: string) =>
      (await r.crew.leadSource(run).blocks({ conversation: "c", now }))
        .map((b) => b.text)
        .join();
    expect(await shown("x")).toMatch(/ t( |$)/);
    expect(await shown("x")).not.toMatch(/ m( |$)/);
    expect(await shown()).not.toMatch(/ t( |$)/);

    await r.crew.send(t.id, "from x", { run: "x" });
    await r.crew.send(t.id, "from main");
    const said = await r.inbox.history(t.id, { limit: 10 });
    expect(
      said.filter((e) => e.author.id === "lead").map((e) => [e.text, e.data]),
    ).toEqual([
      ["do", { run: "x" }],
      ["from x", { run: "x" }],
      ["from main", undefined],
    ]);
    // Its own stop is no news to it; another run's is said by the crew.
    await r.crew.stop(m.id, undefined, { by: "lead" });
    await r.crew.stop(t.id, "enough", { by: "lead" });
    const last = async (id: string) =>
      (await r.inbox.history(id, { limit: 50 })).at(-1);
    expect((await last(m.id))?.author.id).toBe("lead");
    expect(await last(t.id)).toMatchObject({
      author: { id: CREW.id },
      data: { by: "lead" },
    });
    await r.crew.close();

    const again = rig({ inbox: r.inbox });
    await again.crew.start();
    expect(again.crew.runOf(await at(t.id))).toBe("x");
    expect(again.crew.runOf(await at(m.id))).toBeNull();
    await again.crew.close();
  });

  test("what the run has not read holds its message, and none of another run's", async () => {
    const r = rig();
    await r.inbox.saveStream(CHAT);
    await r.crew.start();
    const t = await r.crew.create({ title: "t", brief: "do", run: "x" });
    await r.crew.send(t.id, "a person's", { by: "p" });
    const { seen } = await r.inbox.cursor("lead", t.id);
    expect((await r.crew.send(t.id, "main's")).status).toBe("added");
    expect((await r.inbox.cursor("lead", t.id)).seen).toBe(seen);
    expect((await r.crew.send(t.id, "x's", { run: "x" })).status).toBe("held");
    await r.crew.close();
  });
});
