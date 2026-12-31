import { describe, expect, test } from "bun:test";
import {
  createInbox,
  createMemoryStore,
  type InboxItem,
  type InboxTool,
  inboxSource,
  inboxText,
  inboxTools,
  type Stream,
} from "@rien7/agent-inbox";
import { invoke } from "@rien7/agent-tools";
import {
  createRun,
  decide,
  defaultClassify,
  defaultWakePolicy,
  emptyWakeState,
  memoryRunStore,
  noteWake,
  park,
  type RunEvent,
  type RunOptions,
  type RunRecord,
  refuse,
  retryTransient,
  type ScreenVerdict,
  unrefuse,
  type WakePolicy,
  weigh,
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
  waitingBy: { person: over.waiting ?? 1, agent: 0, system: 0 },
  waitingUnread: over.waiting ?? 1,
  waitingUnreadBy: { person: over.waiting ?? 1, agent: 0, system: 0 },
  messagesBy: { person: 1, agent: 0, system: 0 },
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
  waitingUnreadSince: "2026-12-25T10:00:00.000Z",
  ...over,
});
const T0 = Date.parse("2026-12-25T10:00:00.000Z");

describe("decide", () => {
  const p: WakePolicy = {
    ...defaultWakePolicy,
    classify: (i) =>
      i.waitingUnread > 0 ? "person" : i.kind === "job" ? "auto" : "never",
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
      waitingUnreadSince: "2026-12-25T10:00:00.000Z",
      latest: {
        author: { id: "p", kind: "person" },
        kind: "message",
        text: "x",
        at: "2026-12-25T10:00:07.500Z",
      },
    });
    expect(decide([still], s, T0 + 8_000, p).wake?.focus).toEqual(["s1"]);
  });

  test("what was read and still waits wakes nobody, nor hurries what is new", () => {
    const s = emptyWakeState();
    const read = item({ unread: 0, untold: 0, waitingUnread: 0, seen: 1 });
    delete read.waitingUnreadSince;
    expect(decide([read], s, T0 + 60_000, p)).toEqual({ park: [] });
    // Nor for a host that classifies by `waiting`.
    const own = { ...p, classify: () => "person" as const };
    expect(decide([read], s, T0 + 60_000, own)).toEqual({ park: [] });
    // An event in the same stream is not the person's message again.
    expect(decide([{ ...read, unread: 1 }], s, T0 + 60_000, p)).toEqual({
      park: [],
    });
    const more = item({ waiting: 2, waitingSince: "2026-12-25T08:00:00.000Z" });
    expect(decide([more], s, T0 + 1_000, p).nextAt).toBe(T0 + 2_000);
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

  const agents = (over: Partial<InboxItem> = {}) =>
    item({
      waitingBy: { person: 0, agent: 1, system: 0 },
      waitingUnreadBy: { person: 0, agent: 1, system: 0 },
      ...over,
    });
  const d = defaultWakePolicy;

  test("who waits decides the class: people and system members as a person, only agents as an agent", () => {
    const by = (person: number, agent: number, system: number) =>
      defaultClassify(
        item({
          waiting: person + agent + system,
          waitingBy: { person, agent, system },
          waitingUnreadBy: { person, agent, system },
        }),
      );
    expect(by(1, 0, 0)).toBe("person");
    expect(by(0, 0, 1)).toBe("person");
    expect(by(1, 3, 0)).toBe("person");
    expect(by(0, 3, 0)).toBe("agent");
    expect(by(0, 0, 0)).toBe("never");
  });

  test("entries that say how they wake: plain ones first, then auto, then screen; never wakes nobody", () => {
    const of = (
      plain: { person: number; agent: number },
      as: { auto: number; screen: number; never: number },
    ) => {
      const n = plain.person + plain.agent;
      const all = n + as.auto + as.screen + as.never;
      return defaultClassify(
        item({
          waiting: all,
          waitingBy: {
            person: plain.person,
            agent: plain.agent,
            system: all - n,
          },
          waitingUnreadBy: {
            person: plain.person,
            agent: plain.agent,
            system: all - n,
          },
          waitingUnreadAs: as,
          waitingUnreadPlainBy: { ...plain, system: 0 },
        }),
      );
    };
    const none = { person: 0, agent: 0 };
    expect(of(none, { auto: 1, screen: 0, never: 0 })).toBe("auto");
    expect(of(none, { auto: 0, screen: 2, never: 0 })).toBe("screen");
    expect(of(none, { auto: 1, screen: 1, never: 1 })).toBe("auto");
    expect(of(none, { auto: 0, screen: 0, never: 2 })).toBe("never");
    // What a person or an agent waits with is not held for the rest.
    expect(of({ person: 1, agent: 0 }, { auto: 1, screen: 1, never: 0 })).toBe(
      "person",
    );
    expect(of({ person: 0, agent: 1 }, { auto: 0, screen: 1, never: 1 })).toBe(
      "agent",
    );
    // An item from before (no counts by how): as it was.
    expect(defaultClassify(item({}))).toBe("person");
  });

  test("from the inbox: auto entries wake up to the hourly cap, never ones not, a person's at once", async () => {
    let t = T0;
    const inbox = createInbox({
      store: createMemoryStore(),
      now: () => {
        t += 1_000;
        return new Date(t).toISOString();
      },
    });
    const members: Stream["members"] = [
      { id: "o", kind: "person" },
      { id: "me", kind: "agent" },
      { id: "feed", kind: "system" },
    ];
    await inbox.saveStream({ id: "c", kind: "chat", members, bindings: [] });
    const tell = (wake: "auto" | "never") =>
      inbox.append(
        "c",
        { author: "feed", kind: "event", body: { text: wake }, wake },
        { basis: null },
      );
    let s = emptyWakeState();
    const now = async (at = t) => decide(await inbox.list("me"), s, at, d).wake;
    await tell("never");
    expect(await now()).toBeUndefined();
    await tell("auto");
    expect(await now()).toEqual({ focus: ["c"], reason: "auto" });
    // The hour's auto wakes, used up elsewhere.
    for (let i = 0; i < d.autoPerHour; i++)
      s = noteWake(s, { focus: ["elsewhere"], reason: "auto" }, [], t);
    expect(await now()).toBeUndefined();
    await inbox.append("c", { author: "o", body: { text: "hi" } });
    expect(await now(t + d.maxWaitMs)).toEqual({
      focus: ["c"],
      reason: "person",
    });
  });

  test("agents' messages gather like a burst and honour quiet hours, outside the hourly cap", () => {
    let s = emptyWakeState();
    expect(decide([agents()], s, T0 + 1_000, d).nextAt).toBe(T0 + 2_000);
    for (let i = 0; i < 6; i++)
      s = noteWake(s, { focus: ["j"], reason: "auto" }, [], T0 + i);
    const { wake } = decide([agents()], s, T0 + 2_000, d);
    expect(wake).toEqual({ focus: ["s1"], reason: "agent", agents: true });
    // Nor does it use the cap up.
    const after = noteWake(s, wake as NonNullable<typeof wake>, [], T0 + 2_000);
    expect(after.autoWakes).toHaveLength(6);
    expect(after.agentWakes).toEqual([T0 + 2_000]);
    const quiet = { ...d, quietHours: (n: number) => n + 60_000 };
    expect(decide([agents()], s, T0 + 5_000, quiet)).toEqual({
      park: [],
      nextAt: T0 + 65_000,
    });
  });

  test("the rate floor, when one is set: people are neither held nor counted", () => {
    // No ceiling of the run's own: it is a policy.
    expect(defaultWakePolicy.agentPerMinute).toBe(Number.POSITIVE_INFINITY);
    const d = { ...defaultWakePolicy, agentPerMinute: 30 };
    let s = emptyWakeState();
    const t = T0 + 10_000;
    for (let i = 0; i < 30; i++)
      s = noteWake(s, { focus: ["x"], reason: "agent", agents: true }, [], t);
    expect(decide([agents()], s, t + 1_000, d)).toEqual({
      park: [],
      nextAt: t + 60_000,
    });
    expect(decide([agents()], s, t + 60_000, d).wake?.reason).toBe("agent");
    const both = decide([agents(), item({ stream: "p" })], s, t + 1_000, d);
    expect(both.wake).toEqual({ focus: ["p"], reason: "person" });
    const mixed = decide(
      [agents(), item({ stream: "p" })],
      emptyWakeState(),
      t,
      d,
    ).wake as NonNullable<ReturnType<typeof decide>["wake"]>;
    expect(mixed).toEqual({ focus: ["p", "s1"], reason: "person" });
    expect(noteWake(emptyWakeState(), mixed, [], t).agentWakes).toEqual([]);
  });

  test("with an auto item too, the turn counts for both; parked never wakes", () => {
    const job = item({ stream: "j", waiting: 0 });
    const with_ = (cls: "auto" | "parked"): WakePolicy => ({
      ...d,
      classify: (i) => (i.stream === "j" ? cls : defaultClassify(i)),
    });
    const { wake } = decide(
      [job, agents()],
      emptyWakeState(),
      T0 + 5_000,
      with_("auto"),
    );
    expect(wake).toEqual({
      focus: ["s1", "j"],
      reason: "auto",
      agents: true,
    });
    expect(
      decide([job], emptyWakeState(), T0 + 5_000, with_("parked")),
    ).toEqual({ park: [] });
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

  test("a refused stream is held as refused with why, until it grows; a new run lets go of it", () => {
    const it = item({});
    const s = refuse(
      noteWake(emptyWakeState(), { focus: ["s1"], reason: "person" }, [it], T0),
      ["s1", "gone"],
      [it],
      "no credentials here",
    );
    expect(s.streams.s1).toMatchObject({
      parkedAt: 1,
      refused: "no credentials here",
    });
    expect(s.streams.gone).toBeUndefined();
    const d = weigh([it], s, T0 + 5_000, p);
    expect(d.wake).toBeUndefined();
    expect(d.held).toEqual([
      { stream: "s1", by: "refused", why: "no credentials here" },
    ]);
    expect(weigh([item({ seq: 2 })], s, T0 + 5_000, p).wake?.focus).toEqual([
      "s1",
    ]);
    // A loop guard's park is not a refusal.
    expect(park(s, [{ stream: "s1", seq: 1 }]).streams.s1?.refused).toBe(
      undefined,
    );
    const again = unrefuse(s);
    expect(again.streams.s1).toEqual({ seen: 0, strikes: 0 });
    expect(decide([it], again, T0 + 5_000, p).wake?.focus).toEqual(["s1"]);
    const plain = emptyWakeState();
    expect(unrefuse(plain)).toBe(plain);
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
    /** What the send throws instead of sending, when it gives one. */
    sendError?: () => unknown;
    store?: ReturnType<typeof memoryRunStore>;
    chat?: boolean;
    carry?: RunOptions["carry"];
    watchdogMs?: number;
    noticeMs?: number;
    policies?: RunOptions["policies"];
  } = {},
) {
  let n = 0;
  const inbox = createInbox({
    store: createMemoryStore(),
    id: () => `e${++n}`,
  });
  const driver = scriptedDriver();
  const sends: {
    id: string;
    text: string;
    shown: string;
    images?: readonly { path: string; mediaType?: string }[];
  }[] = [];
  const idles: string[] = [];
  let run: ReturnType<typeof createRun>;
  const source = inboxSource({
    inbox,
    reader: () => "a",
    focus: () => run.focus(),
    ...(opts.chat ? { inline: () => ["s1"] } : {}),
  });
  const engine = {
    open: async () => undefined,
    send: async (
      conversation: string,
      m: {
        id: string;
        text: string;
        images?: readonly { path: string; mediaType?: string }[];
      },
    ) => {
      if (opts.failSend?.()) throw new Error("rejected");
      const error = opts.sendError?.();
      if (error !== undefined) throw error;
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
    noticeMs: opts.noticeMs ?? 10,
    // Longer than any test: a machine that stalls is not a turn that does.
    watchdogMs: opts.watchdogMs ?? 60_000,
    graceMs: 30,
    tickMs: 0,
    ...(opts.chat ? { chat: "s1" } : {}),
    ...(opts.carry ? { carry: opts.carry } : {}),
    ...(opts.policies ? { policies: opts.policies } : {}),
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
    expect(run.scope()).toMatchObject({
      reader: "a",
      stream: "s1",
      read: [{ stream: "s1", from: 1, to: 2 }],
    });

    driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => sends.length === 2, "reminder turn");
    // A follow-up carries what its parent was given.
    expect(run.scope()?.read).toEqual([{ stream: "s1", from: 1, to: 2 }]);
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

  test("usage: the growth of each session's running total, summed per turn, with the turn's time", async () => {
    const { inbox, driver, run, say, ends, events } = setup();
    await inbox.saveStream(S1);
    await run.start();
    await say("hi");
    await until(() => run.current()?.state === "active", "active");
    driver.emit({
      kind: "usage",
      session: "x",
      tokens: { input: 100, output: 10, cacheRead: 40 },
    });
    driver.emit({
      kind: "usage",
      session: "x",
      tokens: { input: 150, output: 30, cacheRead: 40 },
    });
    // Another session counts from 0.
    driver.emit({
      kind: "usage",
      session: "y",
      tokens: { input: 5, output: 1 },
    });
    await inbox.append("s1", { author: "a", body: { text: "ok" } });
    driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => ends().length === 1, "end");
    const end = ends()[0]?.end;
    expect(end?.usage).toEqual({ input: 155, output: 31, cacheRead: 40 });
    expect(end?.ms).toBeGreaterThanOrEqual(0);
    expect(
      events.filter((e) => e.kind === "usage").map((e) => e.tokens),
    ).toEqual([
      { input: 100, output: 10, cacheRead: 40 },
      { input: 50, output: 20, cacheRead: 0 },
      { input: 5, output: 1 },
    ]);
    // Between turns: reported, with no turn.
    driver.emit({
      kind: "usage",
      session: "x",
      tokens: { input: 160, output: 30 },
    });
    expect(events.at(-1)).toMatchObject({ kind: "usage", turn: null });
  });

  test("usage: what the runtime prices is summed as the tokens are; what it does not price has no cost", async () => {
    const { inbox, driver, run, say, ends, events } = setup();
    await inbox.saveStream(S1);
    await run.start();
    await say("hi");
    await until(() => run.current()?.state === "active", "active");
    for (const cost of [0.25, 0.75])
      driver.emit({
        kind: "usage",
        session: "x",
        tokens: { input: 100 * cost, output: 4 * cost, cost },
      });
    driver.emit({
      kind: "usage",
      session: "y",
      tokens: { input: 5, output: 1 },
    });
    await inbox.append("s1", { author: "a", body: { text: "ok" } });
    driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => ends().length === 1, "end");
    expect(ends()[0]?.end.usage).toEqual({ input: 80, output: 4, cost: 0.75 });
    const usage = events.filter((e) => e.kind === "usage");
    expect(usage.map((e) => e.tokens.cost)).toEqual([0.25, 0.5, undefined]);
  });

  test("a turn's end says how long the model's first output took, and each message posted while it ran", async () => {
    const { inbox, driver, run, say, ends } = setup();
    await inbox.saveStream(S1);
    await inbox.saveStream({ ...S1, id: "s2" });
    await run.start();
    // Before anything was sent: a session says again what it did before.
    driver.emit({ kind: "activity", output: true });
    await say("hi");
    await until(() => run.current()?.state === "active", "active");
    // The runtime at work is not the model putting something out.
    driver.emit({ kind: "activity" });
    await new Promise((r) => setTimeout(r, 30));
    driver.emit({ kind: "activity", output: true });
    await new Promise((r) => setTimeout(r, 30));
    driver.emit({ kind: "activity", output: true });
    const post = async (stream: string) => {
      const r = await inbox.append(stream, {
        author: "a",
        body: { text: "x" },
      });
      if (!("entry" in r)) throw new Error("not appended");
      return { stream, seq: r.entry.seq };
    };
    const posts = [await post("s2"), await post("s1")];
    driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => ends().length === 1, "end");
    const end = ends()[0]?.end;
    expect(end?.firstOutputMs).toBeGreaterThanOrEqual(25);
    expect(end?.firstOutputMs).toBeLessThan((end?.ms ?? 0) - 20);
    expect(end?.posted).toEqual(["s1"]);
    expect(end?.posts).toEqual(posts);
    // The next turn starts over: nothing came out of the model in it.
    await say("again");
    await until(() => run.current()?.state === "active", "active again");
    driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => ends().length === 2, "second end");
    expect(ends()[1]?.end.posts).toEqual([]);
    expect(ends()[1]?.end).not.toHaveProperty("firstOutputMs");
  });

  test("usage: a report names its session, and what no agent's own count covers", async () => {
    const { inbox, driver, run, say, events } = setup();
    await inbox.saveStream(S1);
    await run.start();
    await say("hi");
    await until(() => run.current()?.state === "active", "active");
    driver.emit({
      kind: "usage",
      session: "x",
      tokens: { input: 100, output: 10 },
      own: { input: 60, output: 6 },
    });
    driver.emit({
      kind: "usage",
      session: "x",
      tokens: { input: 180, output: 20 },
      own: { input: 120, output: 12 },
    });
    // All of it the root's own: nothing unattributed.
    driver.emit({
      kind: "usage",
      session: "x",
      tokens: { input: 190, output: 21 },
      own: { input: 130, output: 13 },
    });
    const usage = events.filter((e) => e.kind === "usage");
    expect(usage).toEqual([
      expect.objectContaining({
        session: "x",
        tokens: { input: 100, output: 10 },
        unattributed: { input: 40, output: 4 },
      }),
      expect.objectContaining({
        tokens: { input: 80, output: 10 },
        unattributed: { input: 20, output: 4 },
      }),
      expect.objectContaining({ tokens: { input: 10, output: 1 } }),
    ]);
    expect(usage[2]).not.toHaveProperty("unattributed");
  });

  test("no reminder where only another agent waits; a person waiting beside it is still reminded of", async () => {
    const { inbox, driver, run, sends, say, ends } = setup();
    const B = { id: "b", kind: "agent" as const };
    await inbox.saveStream({
      ...S1,
      id: "s2",
      members: [B, { id: "a", kind: "agent" }],
    });
    await inbox.saveStream(S1);
    await run.start();
    const fromB = (text: string) =>
      inbox.append("s2", { author: "b", body: { text } }, { basis: null });
    await fromB("fyi");
    await until(() => run.current()?.state === "active", "active");
    expect(run.current()?.reason).toBe("agent");
    expect(sends[0]?.shown).toContain("Replying to them is optional");
    driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => ends().length === 1, "end");
    expect(ends()[0]).toMatchObject({ end: { unanswered: [] }, next: null });
    await say("hello?");
    await fromB("fyi 2");
    await until(() => run.current()?.state === "active", "active");
    expect(run.current()?.reason).toBe("person");
    driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => ends().length === 2, "second end");
    expect(ends()[1]).toMatchObject({ next: { focus: ["s1"] } });
    await run.close();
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

  test("a refused open parks its streams at once, held as refused with why; something new tries again", async () => {
    let refusing = true;
    const { inbox, run, sends, say, ends, events } = setup({
      sendError: () =>
        refusing
          ? Object.assign(new Error("mcpServers: no credentials here"), {
              failure: "refused",
            })
          : undefined,
    });
    await inbox.saveStream(S1);
    await run.start();
    await say("hi");
    await until(() => ends().length === 1, "refused");
    expect(ends()[0]).toMatchObject({
      end: {
        outcome: "failed",
        failure: "refused",
        reason: "mcpServers: no credentials here",
      },
      next: null,
    });
    // Not tried again as it is: no strikes to burn, held for why it was refused.
    await until(
      () =>
        events.some(
          (e) =>
            e.kind === "held" &&
            e.held.some(
              (h) =>
                h.by === "refused" &&
                h.why === "mcpServers: no credentials here",
            ),
        ),
      "held as refused",
    );
    await sleep(60);
    expect(ends()).toHaveLength(1);
    expect(events.some((e) => e.kind === "parked")).toBe(true);
    // Something new in the stream: tried again, once.
    refusing = false;
    await say("again");
    await until(() => sends.length === 1, "tried again");
    expect(sends[0]?.shown).toContain("again");
  });

  test("the watchdog stops a quiet turn as stalled; an approval pauses it", async () => {
    const { inbox, driver, run, say, ends, events } = setup({
      watchdogMs: 80,
    });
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
      read: [{ stream: "s1", from: 1, to: 3 }],
    };
    store.record = { turn, wake: emptyWakeState() };
    const a = setup({ store });
    await a.inbox.saveStream(S1);
    await a.run.start();
    await until(() => a.sends.length === 1, "resent");
    expect(a.sends[0]?.id).toBe("t-old");
    expect(a.run.current()).toMatchObject({ reason: "recover", attempt: 2 });
    // What the turn was given is kept with it, so its tools see the same.
    await until(() => a.run.current()?.state === "active", "resent active");
    expect(a.run.scope()?.read).toEqual([{ stream: "s1", from: 1, to: 3 }]);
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

describe("chat mode", () => {
  test("the texts are the turn's own text, images with them; two sends, no reminder", async () => {
    const { inbox, driver, run, sends, ends } = setup({ chat: true });
    await inbox.saveStream(S1);
    await run.start();
    await inbox.append(
      "s1",
      {
        author: "p",
        body: {
          text: "看看这张",
          attachments: [
            { name: "a.png", uri: "/tmp/a.png", mediaType: "image/png" },
            { name: "b.pdf", uri: "/tmp/b.pdf", mediaType: "application/pdf" },
          ],
        },
      },
      { basis: null },
    );
    await inbox.append(
      "s1",
      { author: "p", body: { text: "是哪里" } },
      { basis: null },
    );
    await until(() => run.current()?.state === "active", "active");
    expect(sends).toHaveLength(1);
    const lines = sends[0]?.text.split("\n") ?? [];
    expect(lines).toHaveLength(4);
    expect(lines[0]).toMatch(/^\[2\d{3}-.*\] 看看这张 \[a\.png, b\.pdf\]$/);
    expect(lines[1]).toContain("是哪里");
    // How they are answered, in a line after them.
    expect(lines[3]).toBe(inboxText().answer());
    expect(sends[0]?.text).not.toContain("inbox:stream/s1");
    expect(sends[0]?.images).toEqual([
      { path: "/tmp/a.png", mediaType: "image/png" },
    ]);
    // The unread block is not repeated in the context.
    expect(sends[0]?.shown).not.toContain("是哪里");
    expect((await inbox.cursor("a", "s1")).seen).toBe(2);

    const [, , post] = inboxTools(inbox);
    const scope = run.scope();
    expect(scope).toMatchObject({ stream: "s1" });
    for (const text of ["稍等，我查一下", "是青岛"])
      expect(
        (
          await invoke(
            post as InboxTool,
            { text },
            { scope: scope ?? { reader: "a" } },
          )
        ).result,
      ).toMatchObject({ ok: true });
    driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => ends().length === 1, "end");
    expect(ends()[0]).toMatchObject({ end: { posted: ["s1"] }, next: null });
    const h = await inbox.history("s1", { limit: 10 });
    expect(h.map((e) => e.text)).toEqual([
      "看看这张",
      "是哪里",
      "稍等，我查一下",
      "是青岛",
    ]);
  });

  test("a text during a turn is steered in as it is and marked read; without steer it waits", async () => {
    const { inbox, driver, run, sends, say, ends, events } = setup({
      chat: true,
    });
    const notices = () => events.filter((e) => e.kind === "notice");
    await inbox.saveStream(S1);
    await run.start();
    await say("一");
    await until(() => run.current()?.state === "active", "active");
    await say("二");
    await until(() => driver.steered.length === 1, "steered");
    expect(driver.steered[0]).toMatch(/\] 二\n/);
    await until(async () => (await inbox.cursor("a", "s1")).seen === 2, "read");

    driver.canSteer = false;
    await say("三");
    await sleep(40);
    expect((await inbox.cursor("a", "s1")).seen).toBe(2);
    // What was steered in is named; what was not has nothing to name.
    expect(notices()).toMatchObject([
      { steered: true, read: [{ stream: "s1", from: 2, to: 2 }] },
      { steered: false },
    ]);
    expect(notices()[1]).not.toHaveProperty("read");
    // The held check still guards a reply written before "三" was seen.
    const [, , post] = inboxTools(inbox);
    const held = await invoke(
      post as InboxTool,
      { text: "好" },
      { scope: run.scope() ?? { reader: "a" } },
    );
    expect(held.result).toMatchObject({ ok: false, error: { code: "held" } });
    await inbox.done("a", "s1");
    driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => ends().length === 1, "end");
    expect(sends).toHaveLength(1);
  });

  test("what goes with the texts follows them, in the turn's text and in a steered one", async () => {
    const asked: string[] = [];
    const { inbox, driver, run, sends, say } = setup({
      chat: true,
      carry: async (entries, turn) => {
        asked.push(turn.state);
        return entries.map((e) => ({ text: `WITH ${e.text}` }));
      },
    });
    await inbox.saveStream(S1);
    await run.start();
    await say("one");
    await until(() => run.current()?.state === "active", "active");
    expect(sends[0]?.text).toMatch(/\] one\n\nWITH one\n/);
    await say("two");
    await until(() => driver.steered.length === 1, "steered");
    expect(driver.steered[0]).toMatch(/\] two\n\nWITH two\n/);
    expect(asked).toEqual(["starting", "active"]);
    await run.close();
  });

  test("a steer the runtime lost is unread again and wakes a turn of its own; the others stay read", async () => {
    const { inbox, driver, run, sends, say, ends, events } = setup({
      chat: true,
    });
    const seen = async () => (await inbox.cursor("a", "s1")).seen;
    const active = () =>
      until(() => run.current()?.state === "active", "active");
    const steer = async (text: string) => {
      const n = driver.steered.length;
      await say(text);
      await until(() => driver.steered.length === n + 1, `steered ${text}`);
      await until(
        () => events.filter((e) => e.kind === "notice").length === n + 1,
        `told of ${text}`,
      );
    };
    await inbox.saveStream(S1);
    await run.start();
    await say("一");
    await active();
    await steer("二");
    await steer("三");
    expect(await seen()).toBe(3);
    expect(run.scope()?.read).toEqual([{ stream: "s1", from: 1, to: 3 }]);

    // During the turn: what it was given no longer has it.
    driver.emit({ kind: "steer_dropped", id: driver.steerIds[1] ?? "" });
    await until(() => events.some((e) => e.kind === "steer_dropped"), "told");
    expect(await seen()).toBe(2);
    expect(run.scope()?.read).toEqual([{ stream: "s1", from: 1, to: 2 }]);
    expect(events.find((e) => e.kind === "steer_dropped")).toMatchObject({
      read: [{ stream: "s1", from: 3, to: 3 }],
    });
    // Told twice, or of one that is not known: nothing more.
    driver.emit({ kind: "steer_dropped", id: driver.steerIds[1] ?? "" });
    driver.emit({ kind: "steer_dropped", id: "other" });
    await inbox.done("a", "s1", { through: 2 });
    driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => sends.length === 2, "a turn of its own");
    expect(sends[1]?.text).toMatch(/\] 三\n/);
    expect(sends[1]?.text).not.toContain("二");

    // With the turn's end, and after it.
    await active();
    await steer("四");
    await inbox.done("a", "s1", { through: 3 });
    driver.emit({ kind: "steer_dropped", id: driver.steerIds[2] ?? "" });
    driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => sends.length === 3, "a third turn");
    expect(sends[2]?.text).toMatch(/\] 四\n/);
    expect(ends()[1]?.end.turn.read).toEqual([
      { stream: "s1", from: 3, to: 3 },
    ]);
    await active();
    await steer("五");
    await inbox.done("a", "s1", { through: 4 });
    driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => ends().length === 3, "ended");
    await until(() => run.current() === null, "idle");
    expect(sends).toHaveLength(3);
    driver.emit({ kind: "steer_dropped", id: driver.steerIds[3] ?? "" });
    await until(() => sends.length === 4, "a fourth turn");
    expect(sends[3]?.text).toMatch(/\] 五\n/);
    expect(events.filter((e) => e.kind === "steer_dropped")).toHaveLength(3);
    await run.close();
  });

  test("a text that comes while another is being steered in is steered in alone, after it", async () => {
    const { inbox, driver, run, say, events } = setup({ chat: true });
    const steer = driver.steer.bind(driver);
    const open: (() => void)[] = [];
    let calls = 0;
    // The runtime takes its time.
    driver.steer = async (...a) => {
      calls++;
      await new Promise<void>((r) => open.push(r));
      return steer(...a);
    };
    await inbox.saveStream(S1);
    await run.start();
    await say("one");
    await until(() => run.current()?.state === "active", "active");
    await say("two");
    await until(() => calls === 1, "steering");
    await say("three");
    await say("four");
    // Well past `noticeMs`.
    await sleep(60);
    expect(calls).toBe(1);
    open.shift()?.();
    await until(() => calls === 2, "the next");
    open.shift()?.();
    await until(async () => (await inbox.cursor("a", "s1")).seen === 4, "read");
    await sleep(40);
    expect(calls).toBe(2);
    expect(driver.steered[0]).toMatch(/\] two\n/);
    expect(driver.steered[0]).not.toContain("three");
    expect(driver.steered[1]).toMatch(/\] three\n.*\] four\n/s);
    expect(driver.steered[1]).not.toContain("two");
    expect(events.filter((e) => e.kind === "notice")).toMatchObject([
      { steered: true, read: [{ stream: "s1", from: 2, to: 2 }] },
      { steered: true, read: [{ stream: "s1", from: 3, to: 4 }] },
    ]);
    await run.close();
  });

  test("a text steered in and not marked read yet is not steered in again", async () => {
    const { inbox, driver, run, say } = setup({ chat: true });
    await inbox.saveStream(S1);
    await run.start();
    await say("one");
    await until(() => run.current()?.state === "active", "active");
    // A record that is slow to write.
    const seen = inbox.seen.bind(inbox);
    let mark = () => {};
    inbox.seen = async (...a) => {
      await new Promise<void>((r) => {
        mark = r;
      });
      return seen(...a);
    };
    await say("two");
    await until(() => driver.steered.length === 1, "steered");
    await say("three");
    await sleep(60);
    expect(driver.steered).toHaveLength(1);
    mark();
    await until(() => driver.steered.length === 2, "the next");
    mark();
    expect(driver.steered[1]).toMatch(/\] three\n/);
    expect(driver.steered[1]).not.toContain("two");
    await run.close();
  });

  test("texts that could not be read are tried again, less and less often, without another one coming", async () => {
    const { inbox, driver, run, say } = setup({ chat: true });
    await inbox.saveStream(S1);
    await run.start();
    await say("one");
    await until(() => run.current()?.state === "active", "active");
    await sleep(30);
    const { read, list } = inbox;
    let failed = 0;
    inbox.read = async (...a) => {
      if (failed++ < 2) throw new Error("busy");
      return read(...a);
    };
    await say("two");
    await until(() => driver.steered.length === 1, "steered after all");
    expect(driver.steered[0]).toMatch(/\] two\n/);

    failed = 0;
    inbox.list = async (...a) => {
      failed++;
      if (failed < 3) throw new Error("busy");
      return list(...a);
    };
    await say("three");
    await until(() => driver.steered.length === 2, "again");
    // Not as fast as it fails (`noticeMs` is 10 here).
    failed = -1_000;
    await say("four");
    await sleep(200);
    expect(failed + 1_000).toBeGreaterThan(1);
    expect(failed + 1_000).toBeLessThan(8);
    await run.close();
  });

  test("a turn sent again does not steer in what its first send is still steering in", async () => {
    const { inbox, driver, run, say, sends } = setup({
      chat: true,
      policies: [retryTransient({ backoffMs: [0] })],
    });
    const steer = driver.steer.bind(driver);
    const open: (() => void)[] = [];
    driver.steer = async (...a) => {
      await new Promise<void>((r) => open.push(r));
      return steer(...a);
    };
    await inbox.saveStream(S1);
    await run.start();
    await say("one");
    await until(() => run.current()?.state === "active", "active");
    await say("two");
    await until(() => open.length === 1, "steering");
    driver.emit({
      kind: "turn_ended",
      outcome: "failed",
      failure: "overloaded",
    });
    await until(
      () => sends.length === 2 && run.current()?.state === "active",
      "sent again",
    );
    expect(sends[1]?.id).toBe(sends[0]?.id as string);
    await sleep(60);
    expect(open).toHaveLength(1);
    await say("three");
    open[0]?.();
    // What came meanwhile follows by itself.
    await until(() => open.length === 2, "the next");
    open[1]?.();
    await until(() => driver.steered.length === 2, "steered");
    expect(driver.steered[1]).toMatch(/\] three\n/);
    expect(driver.steered[1]).not.toContain("two");
    await run.close();
  });

  for (const when of ["in the turn", "before it is sent again"])
    test(`a steer to a runtime that exited (${when}) holds nothing back, and its late answer counts for nothing`, async () => {
      const { inbox, driver, run, say, sends, ends } = setup({
        chat: true,
        policies: [retryTransient({ backoffMs: [40] })],
      });
      const steer = driver.steer.bind(driver);
      let late = (_: boolean) => {};
      driver.steer = () =>
        new Promise<boolean>((r) => {
          late = r;
        });
      await inbox.saveStream(S1);
      await run.start();
      await say("one");
      await until(() => run.current()?.state === "active", "active");
      await say("two");
      await sleep(40);
      driver.steer = steer;
      if (when !== "in the turn") {
        driver.emit({
          kind: "turn_ended",
          outcome: "failed",
          failure: "overloaded",
        });
        await until(() => ends().length === 1, "ended");
      }
      driver.emit({ kind: "exited", reason: "crash" });
      await until(
        () => sends.length === 2 && run.current()?.state === "active",
        "sent again",
      );
      expect(sends[1]?.id).toBe(sends[0]?.id as string);
      // By itself: nothing else comes.
      await until(() => driver.steered.length === 1, "steered into the next");
      expect(driver.steered[0]).toMatch(/\] two\n/);
      await until(
        async () => (await inbox.cursor("a", "s1")).seen === 2,
        "read",
      );
      await say("three");
      late(true);
      await until(() => driver.steered.length === 2, "and what follows");
      expect(driver.steered[1]).toMatch(/\] three\n/);
      expect(driver.steered[1]).not.toContain("two");
      await sleep(40);
      expect(driver.steered).toHaveLength(2);
      expect(run.scope()?.read).toEqual([{ stream: "s1", from: 1, to: 3 }]);
      await run.close();
    });

  test("sent again to a runtime that lives, a turn waits with the chat's texts only, and has what the first steer brought", async () => {
    const { inbox, driver, run, say, sends } = setup({
      chat: true,
      policies: [retryTransient({ backoffMs: [0] })],
    });
    const steer = driver.steer.bind(driver);
    let late = (_: boolean) => {};
    driver.steer = () =>
      new Promise<boolean>((r) => {
        late = r;
      });
    await inbox.saveStream(S1);
    await inbox.saveStream({ ...S1, id: "s2" });
    await run.start();
    await say("one");
    await until(() => run.current()?.state === "active", "active");
    await say("two");
    await sleep(40);
    driver.steer = steer;
    driver.emit({
      kind: "turn_ended",
      outcome: "failed",
      failure: "overloaded",
    });
    await until(
      () => sends.length === 2 && run.current()?.state === "active",
      "sent again",
    );
    await inbox.append(
      "s2",
      { author: "p", body: { text: "elsewhere" } },
      { basis: null },
    );
    await until(() => driver.steered.length === 1, "told of the other");
    expect(driver.steered[0]).toContain("inbox:stream/s2");
    expect(driver.steered[0]).not.toContain("two");
    late(true);
    await until(
      async () => (await inbox.cursor("a", "s1")).seen === 2,
      "read after all",
    );
    await sleep(40);
    expect(driver.steered).toHaveLength(1);
    expect(run.scope()?.read).toContainEqual({ stream: "s1", from: 1, to: 2 });
    await run.close();
  });

  for (const what of ["taken", "not taken", "for a runtime that exited"])
    test(`a notice still being steered in when its turn is sent again, ${what}: told once, and recorded as it was`, async () => {
      const { inbox, driver, run, say, sends, events } = setup({
        chat: true,
        policies: [retryTransient({ backoffMs: [0] })],
      });
      const steer = driver.steer.bind(driver);
      const open: ((took: boolean) => void)[] = [];
      const texts: string[] = [];
      driver.steer = (text) => {
        texts.push(text);
        return new Promise<boolean>((r) => open.push(r));
      };
      const other = (stream: string) =>
        inbox.append(
          stream,
          { author: "p", body: { text: "elsewhere" } },
          { basis: null },
        );
      const told = async (stream: string) =>
        (await inbox.cursor("a", stream)).told;
      await inbox.saveStream(S1);
      for (const id of ["s2", "s3"]) await inbox.saveStream({ ...S1, id });
      await run.start();
      await say("one");
      await until(() => run.current()?.state === "active", "active");
      await sleep(30);
      await other("s2");
      await until(() => texts.length === 1, "steering");
      expect(texts[0]).toContain("inbox:stream/s2");
      const exited = what === "for a runtime that exited";
      driver.emit(
        exited
          ? { kind: "exited", reason: "crash" }
          : { kind: "turn_ended", outcome: "failed", failure: "overloaded" },
      );
      await until(
        () => sends.length === 2 && run.current()?.state === "active",
        "sent again",
      );
      driver.steer = (text, ...rest) => {
        texts.push(text);
        return steer(text, ...rest);
      };
      const notices = () => events.filter((e) => e.kind === "notice").length;
      const before = notices();
      await other("s2");
      await other("s3");
      await sleep(60);
      if (exited) {
        // The next runtime is told of both, and the late answer changes nothing.
        expect(texts).toHaveLength(2);
        expect(texts[1]).toContain("inbox:stream/s2: 2 new");
        expect(texts[1]).toContain("inbox:stream/s3");
        open[0]?.(true);
        await sleep(40);
        expect(texts).toHaveLength(2);
        expect(notices()).toBe(before + 1);
        await run.close();
        return;
      }
      expect(texts).toHaveLength(1);
      open[0]?.(what === "taken");
      await until(() => texts.length === 2, "what came meanwhile");
      // Of what the first told, nothing more.
      expect(texts[1]).toContain(
        `inbox:stream/s2: ${what === "taken" ? 1 : 2} new`,
      );
      expect(texts[1]).toContain("inbox:stream/s3: 1 new");
      await until(
        async () => (await told("s2")) === 2 && (await told("s3")) === 1,
        "recorded",
      );
      await sleep(40);
      expect(texts).toHaveLength(2);
      // The first is not said of the turn as it is now.
      expect(notices()).toBe(before + 1);
      await run.close();
    });

  test("a notice taken as its turn was sent again is not told a second time", async () => {
    const { inbox, driver, run, say, sends } = setup({
      chat: true,
      policies: [retryTransient({ backoffMs: [0] })],
    });
    let took = (_: boolean) => {};
    let calls = 0;
    driver.steer = () => {
      calls++;
      return new Promise<boolean>((r) => {
        took = r;
      });
    };
    await inbox.saveStream(S1);
    await inbox.saveStream({ ...S1, id: "s2" });
    await run.start();
    await say("one");
    await until(() => run.current()?.state === "active", "active");
    await sleep(30);
    await inbox.append(
      "s2",
      { author: "p", body: { text: "elsewhere" } },
      { basis: null },
    );
    await until(() => calls === 1, "steering");
    driver.emit({
      kind: "turn_ended",
      outcome: "failed",
      failure: "overloaded",
    });
    await until(
      () => sends.length === 2 && run.current()?.state === "active",
      "sent again",
    );
    took(true);
    await until(
      async () => (await inbox.cursor("a", "s2")).told === 1,
      "recorded",
    );
    await sleep(60);
    expect(calls).toBe(1);
    await run.close();
  });

  test("while the inbox fails, new entries do not have it tried at every notice", async () => {
    const { inbox, run, say } = setup({ chat: true, noticeMs: 20 });
    await inbox.saveStream(S1);
    await run.start();
    await say("0");
    await until(() => run.current()?.state === "active", "active");
    await sleep(50);
    let tries = 0;
    // It takes a moment to fail, and entries come meanwhile.
    inbox.list = async () => {
      tries++;
      await sleep(12);
      throw new Error("busy");
    };
    const end = Date.now() + 600;
    for (let n = 1; Date.now() < end; n++) {
      await say(String(n));
      await sleep(3);
    }
    // At every notice it would be some 18.
    expect(tries).toBeGreaterThan(2);
    expect(tries).toBeLessThan(11);
    await run.close();
  });

  test("a turn does not take over how long the one before it had come to wait", async () => {
    const { inbox, driver, run, say, sends } = setup({
      chat: true,
      noticeMs: 20,
    });
    await inbox.saveStream(S1);
    await run.start();
    await say("one");
    await until(() => run.current()?.state === "active", "active");
    await sleep(50);
    const list = inbox.list;
    let tries = 0;
    const busy = async () => {
      tries++;
      throw new Error("busy");
    };
    inbox.list = busy;
    await say("two");
    // The next would be 640 ms off.
    await until(() => tries === 5, "slow by now", 3_000);
    inbox.list = list;
    // The first look in the next turn fails too.
    run.on((e) => {
      if (e.kind !== "turn_started") return;
      inbox.list = async () => {
        inbox.list = list;
        return busy();
      };
    });
    driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => tries === 6, "the next turn, and its first failure");
    expect(sends).toHaveLength(2);
    // Said to the record alone: nothing but the wait brings the turn to look.
    const at = Date.now();
    let looked = 0;
    inbox.list = async (...a) => {
      looked ||= Date.now();
      return list(...a);
    };
    await until(() => looked > 0, "tried again", 3_000);
    expect(looked - at).toBeLessThan(500);
    await run.close();
  });

  test("a new entry has a long wait after failures cut short, once", async () => {
    const { inbox, driver, run, say } = setup({ chat: true, noticeMs: 40 });
    await inbox.saveStream(S1);
    await run.start();
    await say("one");
    await until(() => run.current()?.state === "active", "active");
    await sleep(80);
    const list = inbox.list;
    let tries = 0;
    inbox.list = async () => {
      tries++;
      throw new Error("busy");
    };
    await say("two");
    // 40, then 80, 160, 320, 640: the next is 1280 ms off.
    await until(() => tries === 5, "slow by now", 3_000);
    inbox.list = list;
    const at = Date.now();
    await say("three");
    await until(() => driver.steered.length === 1, "told");
    expect(Date.now() - at).toBeLessThan(1_000);
    expect(driver.steered[0]).toMatch(/\] two\n.*\] three\n/s);
    await run.close();
  });

  test("a steer that never returns holds back its own turn's texts only", async () => {
    const { inbox, driver, run, say, ends, sends } = setup({ chat: true });
    const steer = driver.steer.bind(driver);
    driver.steer = () => new Promise<boolean>(() => {});
    await inbox.saveStream(S1);
    await run.start();
    await say("one");
    await until(() => run.current()?.state === "active", "active");
    await say("two");
    await sleep(40);
    driver.steer = steer;
    driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => ends().length === 1, "ended");
    await until(
      () => sends.length === 2 && run.current()?.state === "active",
      "a turn for what was not taken",
    );
    await say("three");
    await until(() => driver.steered.length === 1, "steered");
    expect(driver.steered[0]).toMatch(/\] three\n/);
    await run.close();
  });

  test("another agent's texts are marked, with what is expected after them", async () => {
    const { inbox, run, sends } = setup({ chat: true });
    await inbox.saveStream({
      ...S1,
      members: [
        { id: "b", kind: "agent", name: "B" },
        { id: "a", kind: "agent" },
      ],
    });
    await run.start();
    await inbox.append("s1", { author: "b", body: { text: "done" } });
    await until(() => sends.length === 1, "turn");
    expect(sends[0]?.text).toMatch(
      /^\[[^\]]+\] \(B, agent\) done\n\nMessages marked as an agent's/,
    );
    await run.close();
  });

  test("bursts end sooner by default", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    const driver = scriptedDriver();
    const at: number[] = [];
    const run = createRun({
      reader: "a",
      conversation: "c",
      inbox,
      driver,
      chat: "s1",
      tickMs: 0,
      engine: { send: async () => void at.push(Date.now()) },
    });
    await inbox.saveStream(S1);
    await run.start();
    const t0 = Date.now();
    await inbox.append(
      "s1",
      { author: "p", body: { text: "hi" } },
      { basis: null },
    );
    await until(() => at.length === 1, "turn", 1_500);
    expect((at[0] ?? 0) - t0).toBeLessThan(1_000);
    await run.close();
  });
});

describe("screen", () => {
  const G: Stream = {
    id: "g",
    kind: "group",
    members: [
      { id: "p", kind: "person" },
      { id: "q", kind: "person" },
      { id: "a", kind: "agent" },
    ],
    bindings: [],
  };

  function screenRig(verdict: (texts: string[]) => "wake" | "skip" | "throw") {
    const inbox = createInbox({ store: createMemoryStore() });
    const driver = scriptedDriver();
    const sends: string[] = [];
    const screened: string[][] = [];
    const events: RunEvent[] = [];
    const run = createRun({
      reader: "a",
      conversation: "a-main",
      inbox,
      driver,
      engine: { send: async (_c, m) => void sends.push(m.text) },
      wake: {
        quietMs: 5,
        maxWaitMs: 20,
        screenWindowMs: 20,
        classify: (i) => (i.waitingUnread > 0 ? "person" : "screen"),
      },
      screen: async (items) => {
        const texts = items.flatMap((i) => i.entries.map((e) => e.text));
        screened.push(texts);
        const v = verdict(texts);
        if (v === "throw") throw new Error("judge down");
        return items.map(() => v);
      },
      noticeMs: 5,
      tickMs: 0,
    });
    run.on((e) => events.push(e));
    const say = (author: string, text: string, mentions?: string[]) =>
      inbox.append(
        "g",
        { author, body: { text }, ...(mentions ? { mentions } : {}) },
        { basis: null },
      );
    return { inbox, driver, run, sends, screened, events, say };
  }

  test("screened-out entries are marked read and told in one note at the next turn; a wake verdict starts an auto turn", async () => {
    let urgent = false;
    const r = screenRig((t) =>
      urgent && t.some((x) => x.includes("urgent")) ? "wake" : "skip",
    );
    await r.inbox.saveStream(G);
    await r.run.start();
    await r.say("p", "one");
    await r.say("q", "two");
    await r.say("p", "three");
    await until(() => r.screened.length === 1, "screened");
    expect(r.screened[0]).toEqual(["one", "two", "three"]);
    await until(
      async () => (await r.inbox.cursor("a", "g")).seen === 3,
      "marked read",
    );
    await r.say("q", "four");
    await r.say("p", "five");
    await until(() => r.screened.length === 2, "screened again");
    expect(r.screened[1]).toEqual(["four", "five"]);
    expect(r.sends).toHaveLength(0);
    expect(await r.inbox.list("a")).toEqual([]);

    // A mention wakes at once; its turn is told what was let pass.
    await r.say("p", "@a what do you think", ["a"]);
    await until(() => r.sends.length === 1, "person turn");
    expect(r.sends[0]).toContain("5 entries up to #5");
    expect(r.sends[0]).toContain("before=6");
    expect(r.sends[0]).toContain("five");
    expect(r.sends[0]).not.toContain(": one");
    await r.inbox.append(
      "g",
      { author: "a", body: { text: "hm" } },
      { basis: null },
    );
    // No context source here: the turn reads the mention itself.
    await r.inbox.done("a", "g");
    r.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => r.run.current() === null, "idle");

    // Told once: a screened-in turn later does not repeat it.
    urgent = true;
    await r.say("q", "urgent: the server is down");
    await until(() => r.sends.length === 2, "screened-in turn");
    expect(r.run.current()?.reason).toBe("auto");
    expect(r.sends[1]).not.toContain("screened");
    expect(
      r.events
        .filter((e) => e.kind === "screened")
        .map((e) => (e.kind === "screened" ? e.results[0]?.verdict : null)),
    ).toEqual(["skip", "skip", "wake"]);
    await r.run.close();
  });

  test("a failing screen skips, and says why; without a screen, such items never wake", async () => {
    const r = screenRig(() => "throw");
    await r.inbox.saveStream(G);
    await r.run.start();
    await r.say("p", "hello all");
    await until(() => r.events.some((e) => e.kind === "screened"), "screened");
    expect(r.events.find((e) => e.kind === "screened")).toMatchObject({
      results: [{ stream: "g", verdict: "skip", error: "judge down" }],
    });
    await r.run.close();

    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(G);
    const sends: string[] = [];
    const bare = createRun({
      reader: "a",
      conversation: "c",
      inbox,
      driver: scriptedDriver(),
      engine: { send: async (_c, m) => void sends.push(m.text) },
      wake: {
        quietMs: 5,
        maxWaitMs: 20,
        screenWindowMs: 5,
        classify: () => "screen",
      },
      tickMs: 0,
    });
    await bare.start();
    await inbox.append(
      "g",
      { author: "p", body: { text: "x" } },
      { basis: null },
    );
    await sleep(60);
    expect(sends).toEqual([]);
    expect((await inbox.cursor("a", "g")).seen).toBe(0);
    await bare.close();
  });

  test("a screen past its timeout is cut off; what it decided still counts, the rest gets screenOnError", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    const H: Stream = { ...G, id: "h" };
    await inbox.saveStream(G);
    await inbox.saveStream(H);
    const events: RunEvent[] = [];
    const run = createRun({
      reader: "a",
      conversation: "c",
      inbox,
      driver: scriptedDriver(),
      engine: { send: async () => {} },
      wake: {
        quietMs: 5,
        maxWaitMs: 20,
        screenWindowMs: 20,
        classify: () => "screen",
      },
      // Decides the first item at once, then hangs until cut off.
      screen: (items, signal) =>
        new Promise((resolve) =>
          signal.addEventListener("abort", () =>
            resolve(items.map((_, i) => (i === 0 ? "skip" : { laterMs: 1 }))),
          ),
        ),
      screenTimeoutMs: 20,
      tickMs: 0,
    });
    run.on((e) => events.push(e));
    // Both are there before the run starts, so one screen sees both.
    await inbox.append(
      "g",
      { author: "p", body: { text: "x" } },
      { basis: null },
    );
    await inbox.append(
      "h",
      { author: "p", body: { text: "y" } },
      { basis: null },
    );
    await run.start();
    await until(() => events.some((e) => e.kind === "screened"), "screened");
    const e = events.find((x) => x.kind === "screened");
    expect(e?.kind === "screened" && e.results.map((r) => r.verdict)).toEqual([
      "skip",
      "later",
    ]);
    expect(e?.kind === "screened" && e.results[0]?.error).toBe(
      "the screen timed out",
    );
    await run.close();

    // Its own inbox: what the first run still had in flight cannot reach it.
    const quiet = createInbox({ store: createMemoryStore() });
    await quiet.saveStream(G);
    await quiet.append(
      "g",
      { author: "p", body: { text: "x" } },
      { basis: null },
    );
    const hung = createRun({
      reader: "a",
      conversation: "c2",
      inbox: quiet,
      driver: scriptedDriver(),
      engine: { send: async () => {} },
      wake: {
        quietMs: 5,
        maxWaitMs: 20,
        screenWindowMs: 5,
        classify: () => "screen",
      },
      screen: () => new Promise(() => {}),
      screenTimeoutMs: 10,
      graceMs: 10,
      tickMs: 0,
    });
    const seen: RunEvent[] = [];
    hung.on((x) => seen.push(x));
    await hung.start();
    await until(() => seen.some((x) => x.kind === "screened"), "hung screened");
    const cut = seen.find((x) => x.kind === "screened");
    expect(cut?.kind === "screened" && cut.results).toEqual([
      {
        stream: "g",
        verdict: "skip",
        from: 1,
        to: 1,
        error: "the screen timed out",
      },
    ]);
    await hung.close();
  });

  // What the screen answers once `close` aborts it; null: it fails.
  const answers: [string, ScreenVerdict | null][] = [
    ["skip", "skip"],
    ["wake", "wake"],
    ["later", { laterMs: 1 }],
    ["a failure", null],
  ];
  for (const [name, verdict] of answers)
    test(`a run closed during a screen drops its verdict (${name}): no wake, nothing marked, nothing screened`, async () => {
      const inbox = createInbox({ store: createMemoryStore() });
      await inbox.saveStream(G);
      await inbox.append(
        "g",
        { author: "p", body: { text: "x" } },
        { basis: null },
      );
      const events: RunEvent[] = [];
      const sends: string[] = [];
      const store = memoryRunStore();
      let asked = 0;
      let aborted = false;
      const run = createRun({
        reader: "a",
        conversation: "c",
        inbox,
        store,
        driver: scriptedDriver(),
        engine: { send: async (_c, m) => void sends.push(m.text) },
        wake: {
          quietMs: 5,
          maxWaitMs: 20,
          screenWindowMs: 5,
          classify: () => "screen",
        },
        screen: (items, signal) => {
          asked++;
          return new Promise((resolve, reject) =>
            signal.addEventListener("abort", () => {
              aborted = true;
              if (verdict === null) reject(new Error("cut off"));
              else resolve(items.map(() => verdict));
            }),
          );
        },
        // A failed screen would wake, were its verdict not dropped.
        screenOnError: "wake",
        screenTimeoutMs: 60_000,
        tickMs: 0,
      });
      run.on((e) => events.push(e));
      await run.start();
      await until(() => asked === 1, "screening");
      const before = structuredClone(await store.get());
      // Only why it waited, until now; from the close on, nothing.
      expect(
        events.splice(0).map((e) => e.kind === "held" && e.held[0]?.by),
      ).toEqual(["screen_window", "screening"]);
      await run.close();
      expect(aborted).toBe(true);
      await sleep(20);
      expect(events).toEqual([]);
      expect(sends).toEqual([]);
      expect(run.current()).toBeNull();
      expect(asked).toBe(1);
      expect((await inbox.cursor("a", "g")).seen).toBe(0);
      expect(await store.get()).toEqual(before);
    });
});

describe("close while a turn is about to start", () => {
  /** Holds the first call that `when` picks until `release`. */
  const gate = () => {
    let open = () => {};
    const released = new Promise<void>((r) => {
      open = r;
    });
    const g = {
      held: false,
      release: () => open(),
      pass: async (when: boolean) => {
        if (!when || g.held) return;
        g.held = true;
        await released;
      },
    };
    return g;
  };
  /** A store that holds the first record `when` picks, before keeping it. */
  const gatedStore = (
    g: ReturnType<typeof gate>,
    when: (r: RunRecord) => boolean,
    record: RunRecord | null = null,
  ) => {
    const s = memoryRunStore();
    s.record = record;
    const put = s.put;
    s.put = async (r) => {
      await g.pass(when(r));
      await put(r);
    };
    return s;
  };

  test("a screen's wake verdict being saved starts no turn", async () => {
    const g = gate();
    let answered = false;
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(S1);
    await inbox.append(
      "s1",
      { author: "p", body: { text: "x" } },
      { basis: null },
    );
    const store = gatedStore(g, () => answered);
    const sends: string[] = [];
    const events: RunEvent[] = [];
    const run = createRun({
      reader: "a",
      conversation: "c",
      inbox,
      store,
      driver: scriptedDriver(),
      engine: { send: async (_c, m) => void sends.push(m.text) },
      wake: {
        quietMs: 5,
        maxWaitMs: 20,
        screenWindowMs: 5,
        classify: () => "screen",
      },
      screen: async (items) => {
        answered = true;
        return items.map(() => "wake" as const);
      },
      tickMs: 0,
    });
    run.on((e) => events.push(e));
    await run.start();
    await until(() => g.held, "verdict being saved");
    await run.close();
    g.release();
    await sleep(20);
    expect(sends).toEqual([]);
    expect(events.filter((e) => e.kind === "turn_started")).toEqual([]);
    expect(run.current()).toBeNull();
    expect(store.record?.turn).toBeNull();
    expect((await inbox.cursor("a", "s1")).seen).toBe(0);
  });

  test("a person's wake whose timer has fired starts no turn", async () => {
    const g = gate();
    const store = memoryRunStore();
    const r = setup({ store });
    await r.inbox.saveStream(S1);
    await r.run.start();
    // The first look only sets the timer; the one after it decides to wake.
    const list = r.inbox.list;
    let looks = 0;
    r.inbox.list = async (...a) => {
      await g.pass(++looks === 2);
      return list(...a);
    };
    await r.say("hi");
    await until(() => g.held, "timer fired");
    // Only why it waited, until now; from the close on, nothing.
    expect(
      r.events.splice(0).map((e) => e.kind === "held" && e.held[0]?.by),
    ).toEqual(["burst"]);
    await r.run.close();
    // Long past the burst's quiet: it would wake.
    await sleep(20);
    g.release();
    await sleep(20);
    expect(r.sends).toEqual([]);
    expect(r.events).toEqual([]);
    expect(r.run.current()).toBeNull();
    expect(store.record?.turn ?? null).toBeNull();
    expect((await r.inbox.cursor("a", "s1")).seen).toBe(0);
  });

  const old = {
    id: "t-old",
    focus: ["s1"],
    reason: "person" as const,
    attempt: 1,
    startedAt: 0,
    state: "active" as const,
  };
  // The turn is already being prepared: its record is being saved.
  const starts: [string, (r: RunRecord) => boolean, RunRecord | null][] = [
    ["wake", (r) => r.turn?.reason === "person", null],
    ["follow-up", (r) => r.turn?.reason === "follow_up", null],
    [
      "recovery",
      (r) => r.turn?.reason === "recover",
      { turn: old, wake: emptyWakeState() },
    ],
  ];
  for (const [name, when, record] of starts)
    test(`a turn being prepared is not sent (${name})`, async () => {
      const g = gate();
      const r = setup({ store: gatedStore(g, when, record) });
      await r.inbox.saveStream(S1);
      await r.run.start();
      if (!record) await r.say("hi");
      if (name === "follow-up") {
        await until(() => r.run.current()?.state === "active", "turn");
        // No reply: it is reminded.
        r.driver.emit({ kind: "turn_ended", outcome: "completed" });
      }
      await until(() => g.held, "being saved");
      const sent = r.sends.length;
      const started = r.events.filter((e) => e.kind === "turn_started").length;
      expect(sent).toBe(name === "follow-up" ? 1 : 0);
      const binds = r.driver.binds;
      await r.run.close();
      g.release();
      await until(() => r.run.current() === null, "let go");
      await sleep(20);
      expect(r.sends).toHaveLength(sent);
      expect(r.events.filter((e) => e.kind === "turn_started")).toHaveLength(
        started,
      );
      // No session is opened for it either.
      expect(r.driver.binds).toBe(binds);
    });

  test("a resend whose session is opening is not sent; a send in flight is aborted once taken", async () => {
    for (const at of ["open", "send"] as const) {
      const g = gate();
      const inbox = createInbox({ store: createMemoryStore() });
      await inbox.saveStream(S1);
      await inbox.append(
        "s1",
        { author: "p", body: { text: "x" } },
        { basis: null },
      );
      const driver = scriptedDriver();
      let opens = 0;
      const sends: string[] = [];
      const run = createRun({
        reader: "a",
        conversation: "c",
        inbox,
        driver,
        engine: {
          open: async () => g.pass(at === "open" && ++opens === 2),
          send: async (_c, m) => {
            await g.pass(at === "send");
            sends.push(m.id);
          },
        },
        policies: [
          (end) =>
            end.outcome === "failed" ? { resend: true, delayMs: 0 } : null,
        ],
        wake: { quietMs: 5, maxWaitMs: 20 },
        tickMs: 0,
      });
      await run.start();
      if (at === "open") {
        await until(() => run.current()?.state === "active", "turn");
        driver.emit({ kind: "turn_ended", outcome: "failed" });
      }
      await until(() => g.held, `held at ${at}`);
      await run.close();
      expect(driver.aborts).toBe(1);
      g.release();
      if (at === "open") {
        await until(() => run.current() === null, "let go");
        expect(sends).toHaveLength(1);
        expect(driver.aborts).toBe(1);
      } else {
        await until(() => driver.aborts === 2, "aborted once taken");
        expect(sends).toHaveLength(1);
      }
    }
  });
});

describe("the runtime's own work", () => {
  const quiet = async (r: ReturnType<typeof setup>) => {
    await r.inbox.append("s1", { author: "a", body: { text: "ok" } });
    r.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => r.run.current() === null, "idle");
  };

  test("background work that ends while idle owes a turn, told what ended", async () => {
    const r = setup();
    await r.inbox.saveStream(S1);
    await r.run.start();
    await r.say("run the tests");
    await until(() => r.run.current()?.state === "active", "turn");
    r.driver.emit({ kind: "task_started", taskId: "t1", type: "shell" });
    await quiet(r);
    // Not one this run saw start: nothing owed.
    r.driver.emit({ kind: "task_ended", taskId: "other", status: "completed" });
    r.driver.emit({
      kind: "task_ended",
      taskId: "t1",
      status: "completed",
      summary: "412 passed",
    });
    await until(() => r.sends.length === 2, "owed turn");
    expect(r.run.current()).toMatchObject({ reason: "runtime", focus: [] });
    expect(r.sends[1]?.text).toContain("t1: completed: 412 passed");
    expect(r.sends[1]?.text).not.toContain("other");
    expect(
      r.events
        .filter((e) => e.kind === "task")
        .map((e) => e.kind === "task" && e.state),
    ).toEqual(["started", "ended"]);
    r.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => r.run.current() === null, "idle");
    await sleep(40);
    expect(r.sends).toHaveLength(2);
  });

  test("a turn the runtime begins itself is the run's turn, and pays what is owed", async () => {
    const r = setup();
    await r.inbox.saveStream(S1);
    await r.run.start();
    await r.say("start it");
    await until(() => r.run.current()?.state === "active", "turn");
    r.driver.emit({ kind: "task_started", taskId: "t1" });
    await quiet(r);
    r.driver.emit({ kind: "task_ended", taskId: "t1", status: "failed" });
    r.driver.emit({ kind: "runtime_turn" });
    expect(r.run.current()).toMatchObject({
      reason: "runtime",
      state: "active",
      native: true,
    });
    expect(r.run.scope()).toMatchObject({ reader: "a" });
    // A failed native turn is not resent: there is no text of ours.
    r.driver.emit({
      kind: "turn_ended",
      outcome: "failed",
      failure: "rate_limited",
    });
    await until(() => r.run.current() === null, "idle");
    await sleep(60);
    expect(r.sends).toHaveLength(1);
    expect(r.ends().at(-1)).toMatchObject({
      end: { turn: { reason: "runtime" } },
      next: null,
    });
  });

  test("work still running at a restart is lost, and the next run says so", async () => {
    const store = memoryRunStore();
    const first = setup({ store });
    await first.inbox.saveStream(S1);
    await first.run.start();
    await first.say("go");
    await until(() => first.run.current()?.state === "active", "turn");
    first.driver.emit({ kind: "task_started", taskId: "t9", title: "build" });
    await quiet(first);
    await first.run.close();

    const second = setup({ store });
    await second.run.start();
    await until(() => second.sends.length === 1, "owed turn after restart");
    expect(second.sends[0]?.text).toContain("t9: lost");
    expect(second.run.current()).toMatchObject({ reason: "runtime" });
  });
});
