import { describe, expect, test } from "bun:test";
import {
  createInbox,
  createMemoryStore,
  type InboxItem,
  inboxSource,
  type Stream,
} from "@rien7/agent-inbox";
import {
  createRun,
  decide,
  defaultWakePolicy,
  emptyWakeState,
  memoryRunStore,
  noteWake,
  park,
  type RunEvent,
  type WakePolicy,
} from "../src/index.ts";
import { scriptedDriver } from "../src/testing.ts";

const until = async (
  cond: () => boolean | Promise<boolean>,
  what = "condition",
  ms = 2_000,
) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 3));
  }
};
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const item = (over: Partial<InboxItem>): InboxItem => ({
  stream: "s1",
  ref: "inbox:stream/s1",
  kind: "chat",
  settle: "read",
  unread: 1,
  untold: 1,
  waiting: 1,
  mentionsYou: false,
  newestAt: "2026-12-25T10:00:00.000Z",
  seq: 1,
  seen: 0,
  latest: {
    author: { id: "p", kind: "person" },
    kind: "message",
    text: "hi",
    at: "2026-12-25T10:00:00.000Z",
  },
  waitingSince: "2026-12-25T10:00:00.000Z",
  ...over,
});
const T0 = Date.parse("2026-12-25T10:00:00.000Z");

describe("decide", () => {
  const p: WakePolicy = {
    ...defaultWakePolicy,
    classify: (i) =>
      i.waiting > 0 ? "person" : i.kind === "job" ? "auto" : "never",
  };

  test("a person's burst waits for quiet, at most maxWait", () => {
    const s = emptyWakeState();
    expect(decide([item({})], s, T0 + 1_000, p)).toEqual({
      park: [],
      nextAt: T0 + 2_000,
    });
    expect(decide([item({})], s, T0 + 2_000, p).wake).toEqual({
      focus: ["s1"],
      reason: "person",
    });
    const still = item({
      waitingSince: "2026-12-25T10:00:00.000Z",
      latest: {
        author: { id: "p", kind: "person" },
        kind: "message",
        text: "x",
        at: "2026-12-25T10:00:07.500Z",
      },
    });
    expect(decide([still], s, T0 + 8_000, p).wake?.focus).toEqual(["s1"]);
  });

  test("auto wakes: capped per hour, quiet hours; people ignore both", () => {
    const job = item({ stream: "j", kind: "job", waiting: 0 });
    let s = emptyWakeState();
    for (let i = 0; i < 6; i++)
      s = noteWake(
        s,
        { focus: ["j"], reason: "auto" },
        [item({ stream: "j", seen: i })],
        T0 + i,
      );
    expect(decide([job], s, T0 + 10, p)).toEqual({
      park: [],
      nextAt: T0 + 3_600_000,
    });
    const quiet: WakePolicy = { ...p, quietHours: (n) => n + 60_000 };
    expect(decide([job], emptyWakeState(), T0, quiet).nextAt).toBe(T0 + 60_000);
    expect(decide([item({}), job], s, T0 + 5_000, quiet).wake).toEqual({
      focus: ["s1"],
      reason: "person",
    });
  });

  test("focus: person first, at most three", () => {
    const items = ["a", "b", "c", "d"].map((x) => item({ stream: x }));
    const job = item({ stream: "j", kind: "job", waiting: 0 });
    expect(
      decide([job, ...items], emptyWakeState(), T0 + 5_000, p).wake?.focus,
    ).toEqual(["a", "b", "c"]);
  });

  test("the loop guard parks a stream woken three times without progress, until it grows", () => {
    const it = item({});
    let s = emptyWakeState();
    for (let i = 0; i < 3; i++)
      s = noteWake(s, { focus: ["s1"], reason: "person" }, [it], T0);
    const d = decide([it], s, T0 + 5_000, p);
    expect(d.wake).toBeUndefined();
    expect(d.park).toEqual([{ stream: "s1", seq: 1 }]);
    s = park(s, d.park);
    expect(decide([it], s, T0 + 5_000, p).wake).toBeUndefined();
    expect(decide([item({ seq: 2 })], s, T0 + 5_000, p).wake?.focus).toEqual([
      "s1",
    ]);
    // Progress resets the strikes.
    const moved = noteWake(
      s,
      { focus: ["s1"], reason: "person" },
      [item({ seen: 1 })],
      T0,
    );
    expect(moved.streams.s1?.strikes).toBe(1);
  });
});

const P = { id: "p", kind: "person" as const, name: "P" };
const S1: Stream = {
  id: "s1",
  kind: "chat",
  members: [P, { id: "a", kind: "agent" }],
  bindings: [],
};

function setup(
  opts: {
    failSend?: () => boolean;
    store?: ReturnType<typeof memoryRunStore>;
  } = {},
) {
  let n = 0;
  const inbox = createInbox({
    store: createMemoryStore(),
    id: () => `e${++n}`,
  });
  const driver = scriptedDriver();
  const sends: { id: string; text: string; shown: string }[] = [];
  const idles: string[] = [];
  let run: ReturnType<typeof createRun>;
  const source = inboxSource({
    inbox,
    reader: () => "a",
    focus: () => run.focus(),
  });
  const engine = {
    open: async () => undefined,
    send: async (conversation: string, m: { id: string; text: string }) => {
      if (opts.failSend?.()) throw new Error("rejected");
      const blocks = await source.blocks({
        conversation,
        now: new Date().toISOString(),
      });
      sends.push({ ...m, shown: blocks.map((b) => b.text).join("\n") });
    },
    idle: async (_c: string, e: { kind: string }) => {
      idles.push(e.kind);
    },
  };
  const events: RunEvent[] = [];
  run = createRun({
    reader: "a",
    conversation: "a-main",
    inbox,
    engine,
    driver,
    source,
    store: opts.store ?? memoryRunStore(),
    wake: { quietMs: 15, maxWaitMs: 100 },
    noticeMs: 10,
    watchdogMs: 80,
    graceMs: 30,
    tickMs: 0,
  });
  run.on((e) => events.push(e));
  const say = (text: string) =>
    inbox.append("s1", { author: "p", body: { text } }, { basis: null });
  const ends = () => events.filter((e) => e.kind === "turn_ended");
  return { inbox, driver, run, sends, idles, events, say, ends };
}

describe("run", () => {
  test("a burst becomes one turn; its context is committed; no reply → one reminder", async () => {
    const { inbox, driver, run, sends, idles, say, ends } = setup();
    await inbox.saveStream(S1);
    await run.start();
    await say("下周去海边");
    await say("订青岛的酒店");
    await until(() => sends.length === 1, "first turn");
    expect(sends[0]?.shown).toContain("订青岛的酒店");
    expect(sends[0]?.text).toContain("inbox:stream/s1");
    await until(
      async () => (await inbox.cursor("a", "s1")).seen === 2,
      "committed",
    );
    expect(run.scope()).toMatchObject({ reader: "a", stream: "s1" });

    driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => sends.length === 2, "reminder turn");
    expect(ends()[0]).toMatchObject({
      end: { outcome: "completed", unanswered: ["s1"] },
    });
    expect(sends[1]?.text).toContain("without a reply in inbox:stream/s1");
    expect(run.current()).toMatchObject({ reason: "follow_up" });
    expect(idles).toEqual(["turn_end"]);

    // The follow-up does not remind again.
    driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => ends().length === 2, "second end");
    await sleep(40);
    expect(sends).toHaveLength(2);
    expect(run.scope()).toBeNull();
  });

  test("a reply (or done) means no reminder", async () => {
    const { inbox, driver, run, sends, say, ends } = setup();
    await inbox.saveStream(S1);
    await run.start();
    await say("在吗");
    await until(() => run.current()?.state === "active", "active");
    expect(
      (await inbox.append("s1", { author: "a", body: { text: "在" } })).status,
    ).toBe("added");
    driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => ends().length === 1, "end");
    expect(ends()[0]).toMatchObject({
      end: { posted: ["s1"], unanswered: [] },
      next: null,
    });
    await sleep(40);
    expect(sends).toHaveLength(1);
  });

  test("new entries during a turn are told in one notice, not shown", async () => {
    const { inbox, driver, run, say, events } = setup();
    await inbox.saveStream(S1);
    await run.start();
    await say("一");
    await until(() => run.current()?.state === "active", "active");
    await say("二");
    await say("三");
    await until(() => driver.steered.length === 1, "notice");
    expect(driver.steered[0]).toContain(
      "inbox:stream/s1: 2 new, 2 waiting on you",
    );
    expect(driver.steered[0]).not.toContain("二");
    expect(events.find((e) => e.kind === "notice")).toMatchObject({
      steered: true,
      streams: ["s1"],
    });
    const c = await inbox.cursor("a", "s1");
    expect([c.seen, c.told]).toEqual([1, 3]);
  });

  test("a transient failure resends the same turn; a refused send commits nothing", async () => {
    let refuse = 0;
    const { inbox, driver, run, sends, say, ends } = setup({
      failSend: () => refuse-- > 0,
    });
    await inbox.saveStream(S1);
    await run.start();
    refuse = 1;
    await say("hi");
    await until(() => ends().length === 1, "refused");
    expect(ends()[0]).toMatchObject({
      end: { outcome: "failed", reason: "rejected" },
    });
    // Nothing was committed, so it is woken again and shown again.
    await until(() => sends.length === 1, "woken again");
    expect(sends[0]?.shown).toContain("hi");
    driver.emit({
      kind: "turn_ended",
      outcome: "failed",
      failure: "overloaded",
    });
    await until(() => ends().length === 2, "failed");
    expect(ends()[1]).toMatchObject({
      next: { resend: true, delayMs: 30_000 },
    });
    expect(run.current()).toBeNull();
  });

  test("the watchdog stops a quiet turn as stalled; an approval pauses it", async () => {
    const { inbox, driver, run, say, ends, events } = setup();
    await inbox.saveStream(S1);
    await run.start();
    await say("hi");
    await until(() => run.current()?.state === "active", "active");
    driver.emit({ kind: "approval", requestId: "r1", type: "permission" });
    await sleep(120);
    expect(ends()).toHaveLength(0);
    expect(events.some((e) => e.kind === "approval")).toBe(true);
    driver.emit({ kind: "approval_answered", requestId: "r1" });
    await until(() => ends().length === 1, "stalled end", 1_000);
    expect(ends()[0]).toMatchObject({ end: { outcome: "stalled" } });
    expect(driver.aborts).toBe(1);
  });

  test("stop aborts; an abort that does not end replaces the session", async () => {
    const { inbox, driver, run, say, ends } = setup();
    await inbox.saveStream(S1);
    await run.start();
    await say("hi");
    await until(() => run.current()?.state === "active", "active");
    driver.abortEnds = false;
    await run.stop();
    await until(() => ends().length === 1, "end");
    expect(driver.closes).toBe(1);
    expect(ends()[0]).toMatchObject({
      end: { outcome: "aborted", reason: "did not stop in time" },
    });
  });

  test("an exited runtime ends the turn and replaces the session", async () => {
    const { inbox, driver, run, say, ends } = setup();
    await inbox.saveStream(S1);
    await run.start();
    await say("hi");
    await until(() => run.current()?.state === "active", "active");
    driver.emit({ kind: "exited", reason: "crash" });
    await until(() => ends().length === 1, "end");
    expect(ends()[0]).toMatchObject({
      end: { outcome: "exited", failure: "runtime_exited" },
      next: { resend: true },
    });
    expect(driver.closes).toBe(1);
  });

  test("after a restart a committed turn is resent with its id; an unconfirmed one is dropped", async () => {
    const store = memoryRunStore();
    const turn = {
      id: "t-old",
      focus: ["s1"],
      reason: "person" as const,
      attempt: 1,
      startedAt: 0,
      state: "active" as const,
    };
    store.record = { turn, wake: emptyWakeState() };
    const a = setup({ store });
    await a.inbox.saveStream(S1);
    await a.run.start();
    await until(() => a.sends.length === 1, "resent");
    expect(a.sends[0]?.id).toBe("t-old");
    expect(a.run.current()).toMatchObject({ reason: "recover", attempt: 2 });
    expect(a.events[0]).toMatchObject({ kind: "recovered", action: "resend" });

    const store2 = memoryRunStore();
    store2.record = {
      turn: { ...turn, state: "starting" },
      wake: emptyWakeState(),
    };
    const b = setup({ store: store2 });
    await b.inbox.saveStream(S1);
    await b.run.start();
    await sleep(30);
    expect(b.sends).toHaveLength(0);
    expect(b.events[0]).toMatchObject({ kind: "recovered", action: "dropped" });
  });

  test("background work runs while idle and gives way to a turn", async () => {
    const { inbox, run, sends, say, events } = setup();
    await inbox.saveStream(S1);
    await run.start();
    let aborted = false;
    run.background(
      "tidy",
      (signal) =>
        new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => {
            aborted = true;
            resolve();
          });
        }),
    );
    await until(
      () =>
        events.some((e) => e.kind === "background" && e.state === "started"),
      "bg",
    );
    await say("hi");
    await until(() => sends.length === 1, "turn");
    expect(aborted).toBe(true);
    expect(
      events
        .filter((e) => e.kind === "background")
        .map((e) => (e as { state: string }).state),
    ).toEqual(["started", "preempted", "ended"]);
  });
});
