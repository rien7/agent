import { describe, expect, test } from "bun:test";
import {
  createInbox,
  createMemoryStore,
  type InboxItem,
  type Stream,
} from "@rien7/agent-inbox";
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
  type WakePolicy,
  weigh,
} from "../src/index.ts";
import { scriptedDriver } from "../src/testing.ts";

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
const S1: Stream = {
  id: "s1",
  kind: "chat",
  members: [
    { id: "p", kind: "person" },
    { id: "a", kind: "agent" },
  ],
  bindings: [],
};

async function setup(options: Partial<RunOptions> = {}) {
  const inbox = createInbox({ store: createMemoryStore() });
  await inbox.saveStream(S1);
  const driver = scriptedDriver();
  const run = createRun({
    reader: "a",
    conversation: "c",
    inbox,
    driver,
    engine: { send: async () => undefined },
    policies: [],
    noticeMs: 5,
    watchdogMs: 10_000,
    graceMs: 30,
    tickMs: 0,
    ...options,
    wake: { quietMs: 10, maxWaitMs: 50, ...options.wake },
  });
  const events: RunEvent[] = [];
  run.on((e) => events.push(e));
  const say = (text = "hi") =>
    inbox.append("s1", { author: "p", body: { text } }, { basis: null });
  const kinds = () => events.map((e) => e.kind);
  const active = () =>
    until(() => run.current()?.state === "active", "an active turn");
  return { inbox, driver, run, events, kinds, say, active };
}

const T0 = Date.parse("2026-12-25T10:00:00.000Z");
const item = (over: Partial<InboxItem> = {}): InboxItem => ({
  stream: "s1",
  ref: "inbox:stream/s1",
  kind: "chat",
  settle: "read",
  unread: 1,
  untold: 1,
  waiting: 1,
  waitingBy: { person: 1, agent: 0, system: 0 },
  waitingUnread: 1,
  waitingUnreadBy: { person: 1, agent: 0, system: 0 },
  messagesBy: { person: 1, agent: 0, system: 0 },
  mentionsYou: false,
  newestAt: new Date(T0).toISOString(),
  seq: 1,
  seen: 0,
  waitingUnreadSince: new Date(T0).toISOString(),
  ...over,
});

describe("weigh: which rule holds what", () => {
  const as = (cls: ReturnType<WakePolicy["classify"]>, o = {}): WakePolicy => ({
    ...defaultWakePolicy,
    classify: () => cls,
    ...o,
  });
  const quiet = { quietHours: (n: number) => n + 60_000 };
  const s0 = emptyWakeState();
  const autos = Array.from({ length: 6 }, (_, i) => T0 + i);
  const later = T0 + 5_000;

  test("each rule names itself, and when it lets go", () => {
    const held = (
      p: WakePolicy,
      state = s0,
      now = later,
      it: Partial<InboxItem> = {},
    ) => {
      const w = weigh([item(it)], state, now, p);
      expect(w.wake).toBeUndefined();
      // What time alone lets go of is when it is decided again.
      expect(w.nextAt).toBe(w.held[0]?.until);
      return w.held.map(({ stream: _, ...h }) => h);
    };
    expect(held(as("person"), s0, T0 + 500)).toEqual([
      { by: "burst", until: T0 + 2_000 },
    ]);
    expect(held(as("agent", quiet))).toEqual([
      { by: "quiet_hours", until: later + 60_000 },
    ]);
    expect(held(as("auto", quiet))).toEqual([
      { by: "quiet_hours", until: later + 60_000 },
    ]);
    expect(
      held(as("agent", { agentPerMinute: 1 }), { ...s0, agentWakes: [T0] }),
    ).toEqual([{ by: "agent_rate", until: T0 + 60_000 }]);
    expect(held(as("auto"), { ...s0, autoWakes: autos })).toEqual([
      { by: "auto_rate", until: T0 + 3_600_000 },
    ]);
    expect(held(as("screen"))).toEqual([
      { by: "screen_window", until: later + 30_000 },
    ]);
    const since = { s1: { since: T0 } };
    expect(held(as("screen"), { ...s0, screening: since })).toEqual([
      { by: "screen_window", until: T0 + 30_000 },
    ]);
    const put = { s1: { since: T0, notBefore: T0 + 90_000 } };
    expect(held(as("screen"), { ...s0, screening: put })).toEqual([
      { by: "screen_later", until: T0 + 90_000 },
    ]);
    const due = weigh(
      [item()],
      { ...s0, screening: since },
      T0 + 40_000,
      as("screen"),
    );
    expect(due.screen).toEqual(["s1"]);
    expect(due.held).toEqual([{ stream: "s1", by: "screening" }]);
    expect(held(as("parked"))).toEqual([{ by: "parked" }]);
  });

  test("the loop guard, as it parks and after; what was read, or wakes nobody, is not held", () => {
    let s = s0;
    for (let i = 0; i < 3; i++)
      s = noteWake(s, { focus: ["s1"], reason: "person" }, [item()], T0);
    const w = weigh([item()], s, later, defaultWakePolicy);
    expect(w.park).toEqual([{ stream: "s1", seq: 1 }]);
    expect(w.held).toEqual([{ stream: "s1", by: "loop_guard" }]);
    s = park(s, w.park);
    expect(weigh([item()], s, later, defaultWakePolicy).held).toEqual(w.held);

    for (const cls of ["never", "person", "parked"] as const)
      expect(weigh([item({ unread: 0 })], s0, later, as(cls)).held).toEqual([]);
    expect(weigh([item()], s0, later, as("never")).held).toEqual([]);
  });

  test("decide is the same decision without it", () => {
    const p = {
      ...defaultWakePolicy,
      ...quiet,
      classify: (i: InboxItem) =>
        i.stream === "job" ? ("auto" as const) : defaultClassify(i),
    };
    const items = [item(), item({ stream: "job" })];
    const { held, ...rest } = weigh(items, s0, later, p);
    expect(held.map((h) => h.stream)).toEqual(["job"]);
    expect(decide(items, s0, later, p)).toEqual(rest);
  });
});

describe("activity", () => {
  test("a turn from what waits to its end; each event finds the snapshot changed", async () => {
    const r = await setup({ wake: { quietMs: 30 } });
    const states: unknown[] = [];
    r.run.on((e) => {
      const a = r.run.activity();
      if (e.kind.startsWith("turn_") || e.kind === "held")
        states.push([e.kind, a.turn?.state ?? null, a.held.map((h) => h.by)]);
    });
    expect(r.run.activity()).toEqual({
      turn: null,
      next: null,
      held: [],
      approvals: [],
      tasks: [],
      background: null,
    });
    await r.run.start();
    await r.say();
    await r.active();
    await until(() => r.kinds().includes("turn_started"), "told");
    const { turn } = r.run.activity();
    expect(turn).toMatchObject({ reason: "person", focus: ["s1"] });
    await r.run.stop();
    await until(() => r.kinds().includes("turn_ended"), "ended");
    // Nothing was read in it (there is no context here), so it is woken for again.
    expect(states.slice(0, 7)).toEqual([
      ["held", null, ["burst"]],
      ["held", null, []],
      ["turn_starting", "starting", []],
      ["turn_started", "active", []],
      ["turn_stopping", "stopping", []],
      ["turn_ending", "ending", []],
      ["turn_ended", null, []],
    ]);
    // It is a copy: changing it changes nothing.
    r.run.activity().held.push({ stream: "x", by: "burst" });
    expect(r.run.activity().held).toEqual([]);
    await r.run.close();
  });

  test("quiet hours hold an agent's stream until they end, and it is said", async () => {
    const end = Date.now() + 3_600_000;
    const r = await setup({
      wake: { classify: () => "auto", quietHours: () => end },
    });
    await r.run.start();
    await r.say();
    await until(() => r.run.activity().held.length === 1, "held");
    const held = [{ stream: "s1", by: "quiet_hours" as const, until: end }];
    expect(r.run.activity().held).toEqual(held);
    expect(r.events).toEqual([{ kind: "held", held }]);
    // Decided again to the same: not said again.
    r.run.poke();
    await new Promise((x) => setTimeout(x, 20));
    expect(r.events).toHaveLength(1);
    await r.run.close();
  });

  test("a resend or a follow-up due later is next; so is a turn owed to work that ended", async () => {
    const r = await setup({
      policies: [
        (e) =>
          e.outcome === "failed" ? { resend: true, delayMs: 60_000 } : null,
      ],
    });
    await r.run.start();
    await r.say();
    await r.active();
    const id = r.run.current()?.id as string;
    r.driver.emit({ kind: "turn_ended", outcome: "failed", failure: "x" });
    await until(() => r.kinds().includes("turn_ended"), "ended");
    expect(r.run.activity()).toMatchObject({
      turn: null,
      next: { id, reason: "person", focus: ["s1"], attempt: 2 },
    });
    expect(r.run.activity().next?.at).toBeGreaterThan(Date.now() + 50_000);
    await r.run.close();

    const o = await setup({ wake: { quietMs: 60_000 } });
    await o.run.start();
    o.driver.emit({
      kind: "task_started",
      taskId: "t1",
      type: "shell",
      title: "tests",
    });
    // Said again with less: what is known stays.
    o.driver.emit({ kind: "task_started", taskId: "t1" });
    expect(o.run.activity().tasks).toEqual([
      {
        taskId: "t1",
        type: "shell",
        title: "tests",
        startedAt: expect.any(Number),
      },
    ]);
    expect(o.events.at(-1)).toEqual({
      kind: "task",
      state: "started",
      taskId: "t1",
      type: "shell",
      title: "tests",
    });
    o.driver.emit({ kind: "task_ended", taskId: "t1", status: "completed" });
    expect(o.run.activity()).toMatchObject({
      tasks: [],
      next: { reason: "runtime", focus: [] },
    });
    await o.run.close();
  });

  test("the runtime's requests: open until answered, or until the turn is over", async () => {
    const r = await setup();
    await r.run.start();
    await r.say();
    await r.active();
    r.driver.emit({ kind: "approval", requestId: "r1", type: "permission" });
    r.driver.emit({ kind: "approval", requestId: "r2", type: "question" });
    const turn = r.run.current()?.id as string;
    expect(r.run.activity().approvals).toEqual([
      { requestId: "r1", type: "permission", since: expect.any(Number), turn },
      { requestId: "r2", type: "question", since: expect.any(Number), turn },
    ]);
    r.driver.emit({ kind: "approval_answered", requestId: "r1" });
    r.driver.emit({ kind: "approval_answered", requestId: "unknown" });
    expect(r.run.activity().approvals.map((a) => a.requestId)).toEqual(["r2"]);
    r.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => r.kinds().includes("turn_ended"), "ended");
    expect(r.run.activity().approvals).toEqual([]);
    expect(
      r.events.flatMap((e) =>
        e.kind === "approval_ended" ? [[e.requestId, e.turn !== null]] : [],
      ),
    ).toEqual([
      ["r1", true],
      ["r2", true],
    ]);
    await r.run.close();
  });

  test("one asked between turns outlives a turn's end; answered, or once the idle runtime says it is done, it is over", async () => {
    const r = await setup();
    await r.run.start();
    const open = () => r.run.activity().approvals.map((a) => a.requestId);
    const ended = () => r.kinds().filter((k) => k === "turn_ended").length;
    r.driver.emit({ kind: "approval", requestId: "idle", type: "permission" });
    expect(r.run.activity().approvals[0]).not.toHaveProperty("turn");
    await r.say();
    await r.active();
    r.driver.emit({ kind: "approval", requestId: "own", type: "permission" });
    // Read, so that nothing wakes it again.
    await r.inbox.seen("a", "s1", 1);
    r.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => ended() === 1, "ended");
    expect(open()).toEqual(["idle"]);
    const over = () =>
      r.events.flatMap((e) =>
        e.kind === "approval_ended" ? [e.requestId] : [],
      );
    expect(over()).toEqual(["own"]);
    r.driver.emit({ kind: "approval_answered", requestId: "idle" });
    expect(open()).toEqual([]);
    r.driver.emit({ kind: "approval", requestId: "more", type: "permission" });
    r.driver.emit({ kind: "turn_ended", outcome: "completed" });
    expect(open()).toEqual([]);
    expect(over()).toEqual(["own", "idle", "more"]);
    await r.run.close();
  });

  test("one asked between turns is over when the runtime is replaced for a turn that would not stop", async () => {
    const r = await setup();
    r.driver.abortEnds = false;
    await r.run.start();
    r.driver.emit({ kind: "approval", requestId: "idle", type: "permission" });
    await r.say();
    await until(() => r.kinds().includes("turn_started"), "told");
    await r.run.stop();
    await until(() => r.kinds().includes("turn_ended"), "replaced");
    expect(r.driver.closes).toBe(1);
    expect(r.run.activity().approvals).toEqual([]);
    await r.run.close();
  });

  test("stopped while it is starting: once the runtime takes it, it is told, and still stopping", async () => {
    let send = () => {};
    const sent = new Promise<void>((done) => {
      send = done;
    });
    let sending = false;
    const r = await setup({
      graceMs: 60_000,
      engine: {
        send: async () => {
          sending = true;
          await sent;
        },
      },
    });
    r.driver.abortEnds = false;
    const states: unknown[] = [];
    r.run.on((e) => {
      if ("turn" in e && e.turn)
        states.push([e.kind, e.turn.state, r.run.activity().turn?.state]);
    });
    await r.run.start();
    await r.say();
    await until(() => sending, "being sent");
    await r.run.stop();
    send();
    await until(() => r.kinds().includes("turn_started"), "told");
    expect(states).toEqual([
      ["turn_starting", "starting", "starting"],
      ["turn_stopping", "stopping", "stopping"],
      ["turn_started", "stopping", "stopping"],
    ]);
    expect(r.run.current()?.state).toBe("stopping");
    r.driver.emit({ kind: "turn_ended", outcome: "aborted" });
    await until(() => r.kinds().includes("turn_ended"), "ended");
    await r.run.close();
  });

  test("stopped while it is being sent: aborted again once the runtime has it, so the session is kept", async () => {
    let send = () => {};
    const sent = new Promise<void>((done) => {
      send = done;
    });
    let sending = false;
    const r = await setup({
      graceMs: 300,
      engine: {
        send: async () => {
          sending = true;
          await sent;
        },
      },
    });
    // An abort before the runtime has the turn ends nothing.
    r.driver.abortEnds = false;
    await r.run.start();
    await r.say();
    await until(() => sending, "being sent");
    await r.run.stop();
    expect(r.driver.aborts).toBe(1);
    // Read, so that nothing wakes it again.
    await r.inbox.seen("a", "s1", 1);
    r.driver.abortEnds = true;
    send();
    await until(() => r.kinds().includes("turn_ended"), "ended");
    const end = r.events.find((e) => e.kind === "turn_ended");
    expect(end?.kind === "turn_ended" && end.end.outcome).toBe("aborted");
    expect(end?.kind === "turn_ended" && end.end.reason).toBeUndefined();
    expect(r.kinds().filter((k) => k.startsWith("turn_"))).toEqual([
      "turn_starting",
      "turn_stopping",
      "turn_started",
      "turn_ending",
      "turn_ended",
    ]);
    // Past the grace: nothing was replaced, and it was asked only once more.
    await new Promise((done) => setTimeout(done, 350));
    expect(r.driver.closes).toBe(0);
    expect(r.driver.aborts).toBe(2);
    await r.run.close();
  });

  describe("between the runtime taking a turn and that being told", () => {
    /** A run whose turn the runtime has, held while what it was given is being committed. */
    async function taken(options: Partial<RunOptions> = {}) {
      let commit = () => {};
      const committed = new Promise<void>((done) => {
        commit = done;
      });
      let held = false;
      const store = memoryRunStore();
      const r = await setup({
        store,
        source: {
          commit: async () => {
            if (held) return [];
            held = true;
            await committed;
            return [{ stream: "s1", from: 1, to: 1 }];
          },
        },
        ...options,
      });
      const turns: unknown[] = [];
      r.run.on((e) => {
        if (!e.kind.startsWith("turn_") && e.kind !== "notice") return;
        const said = "end" in e ? e.end.turn : "turn" in e ? e.turn : null;
        turns.push([
          e.kind,
          said?.id === id ? "it" : said?.id,
          r.run.activity().turn?.state ?? null,
        ]);
      });
      let id: string | undefined;
      r.run.on((e) => {
        if (e.kind === "turn_starting") id ??= e.turn.id;
      });
      await r.run.start();
      await r.say();
      await until(() => held, "being committed");
      // Nothing more wakes it: only this turn is looked at.
      await r.inbox.seen("a", "s1", 1);
      turns.length = 0;
      id = r.run.current()?.id;
      return { ...r, store, commit, turns };
    }
    const over = (r: { kinds(): string[] }) =>
      until(() => r.kinds().includes("turn_ended"), "ended");

    test("the snapshot says active when the event does, not before; the record does at once", async () => {
      const r = await taken();
      expect(r.kinds()).not.toContain("turn_started");
      expect(r.run.activity().turn?.state).toBe("starting");
      expect(r.run.current()?.state).toBe("starting");
      // Saved for something else meanwhile: a restart must know the runtime has it.
      r.driver.emit({ kind: "task_started", taskId: "t" });
      await until(() => r.store.record?.tasks?.t !== undefined, "saved");
      expect(r.store.record?.turn?.state).toBe("active");
      r.commit();
      await until(() => r.kinds().includes("turn_started"), "told");
      expect(r.turns).toEqual([["turn_started", "it", "active"]]);
      const e = r.events.find((x) => x.kind === "turn_started");
      expect(e?.kind === "turn_started" && e.turn).toMatchObject({
        state: "active",
        read: [{ stream: "s1", from: 1, to: 1 }],
      });
      await r.run.close();
    });

    test("ended by the runtime: started is told first, then the end", async () => {
      const r = await taken();
      r.driver.emit({ kind: "turn_ended", outcome: "completed" });
      // Its process goes with the turn: that is no other end.
      r.driver.emit({ kind: "exited" });
      r.commit();
      await over(r);
      expect(r.turns).toEqual([
        ["turn_started", "it", "active"],
        ["turn_ending", "it", "ending"],
        ["turn_ended", "it", null],
      ]);
      const e = r.events.find((x) => x.kind === "turn_ended");
      expect(e?.kind === "turn_ended" && e.end.outcome).toBe("completed");
      await until(() => r.driver.closes === 1, "let go of the process");
      await r.run.close();
    });

    test("stopped: started is told as stopping, and it is aborted once", async () => {
      const r = await taken({ graceMs: 60_000 });
      await r.run.stop();
      r.commit();
      await over(r);
      expect(r.turns).toEqual([
        ["turn_stopping", "it", "stopping"],
        ["turn_started", "it", "stopping"],
        ["turn_ending", "it", "ending"],
        ["turn_ended", "it", null],
      ]);
      expect(r.driver.aborts).toBe(1);
      await r.run.close();
    });

    test("stopped and given up on: its end is told, and no start after it", async () => {
      const r = await taken({ graceMs: 5 });
      r.driver.abortEnds = false;
      await r.run.stop();
      await over(r);
      const { length } = r.events;
      r.commit();
      // What comes next is told after all that was left of it.
      await r.say("more");
      await until(() => r.events.length > length, "the next");
      expect(r.turns.slice(0, 3)).toEqual([
        ["turn_stopping", "it", "stopping"],
        ["turn_ending", "it", "ending"],
        ["turn_ended", "it", null],
      ]);
      expect(
        r.events.some(
          (e) => e.kind === "turn_started" && e.turn.id === undefined,
        ),
      ).toBe(false);
      expect(r.events.slice(length).map((e) => e.kind)).not.toContain(
        "turn_started",
      );
      await r.run.close();
    });

    test("what comes in is noticed, after the start is told", async () => {
      const r = await taken({ noticeMs: 1 });
      await r.say("more");
      // Past the notice's time: it waits for the start all the same.
      await new Promise((done) => setTimeout(done, 20));
      expect(r.kinds()).not.toContain("notice");
      r.commit();
      await until(() => r.kinds().includes("notice"), "noticed");
      expect(r.turns).toEqual([
        ["turn_started", "it", "active"],
        ["notice", "it", "active"],
      ]);
      await r.run.close();
    });

    test("a record that cannot be saved is reported, and the turn goes on to its end", async () => {
      const store = memoryRunStore();
      const put = store.put;
      let fails = false;
      store.put = async (x) => {
        if (fails) throw new Error("disk full");
        await put(x);
      };
      const r = await taken({ store });
      fails = true;
      r.commit();
      await until(() => r.kinds().includes("turn_started"), "told");
      fails = false;
      expect(r.events).toContainEqual({ kind: "error", error: "disk full" });
      r.driver.emit({ kind: "turn_ended", outcome: "completed" });
      await over(r);
      await r.run.close();
    });
  });

  test("a listener that throws changes nothing: the turn ends, is kept as ended, and the others hear it", async () => {
    const store = memoryRunStore();
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(S1);
    const driver = scriptedDriver();
    const run = createRun({
      reader: "a",
      conversation: "c",
      inbox,
      driver,
      store,
      engine: { send: async () => undefined },
      policies: [],
      tickMs: 0,
      wake: { quietMs: 5, maxWaitMs: 20 },
    });
    const thrower: string[] = [];
    run.on((e) => {
      thrower.push(e.kind);
      if (e.kind === "turn_ending") throw new Error("listener down");
    });
    const heard: string[] = [];
    run.on((e) => heard.push(e.kind));
    await run.start();
    await inbox.append(
      "s1",
      { author: "p", body: { text: "hi" } },
      { basis: null },
    );
    await until(() => run.current()?.state === "active", "a turn");
    await inbox.seen("a", "s1", 1);
    driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => run.activity().turn === null, "settled");
    await until(() => heard.includes("turn_ended"), "told");
    expect(thrower).toContain("turn_ended");
    expect(heard).toContain("turn_ending");
    expect(heard).not.toContain("error");
    expect((await store.get())?.turn).toBeNull();
    await run.close();
  });

  test("held: by stream, whatever the inbox lists first; read elsewhere, it is held no more", async () => {
    const r = await setup({ wake: { classify: () => "parked" } });
    // A group's talk waits on nobody, so the inbox lists what is newest first.
    const talk: Stream = {
      ...S1,
      kind: "group",
      members: [...S1.members, { id: "q", kind: "person" }],
    };
    await r.inbox.saveStream({ ...talk, id: "s1" });
    await r.inbox.saveStream({ ...talk, id: "s2" });
    const say = (stream: string) =>
      r.inbox.append(
        stream,
        { author: "p", body: { text: "x" } },
        { basis: null },
      );
    const first = async () => (await r.inbox.list("a"))[0]?.stream;
    await r.run.start();
    await say("s2");
    await until(() => r.run.activity().held.length === 1, "one held");
    await say("s1");
    await until(() => r.run.activity().held.length === 2, "both held");
    const before = await first();
    const s1 = { stream: "s1", by: "parked" as const };
    const s2 = { stream: "s2", by: "parked" as const };
    expect(r.run.activity().held).toEqual([s1, s2]);
    const n = r.events.length;
    // The other one is listed first now.
    await new Promise((done) => setTimeout(done, 5));
    await say(before === "s1" ? "s2" : "s1");
    expect(await first()).not.toBe(before);
    await new Promise((done) => setTimeout(done, 20));
    expect(r.events).toHaveLength(n);

    // Someone else's reading is not its own.
    await r.inbox.seen("p", "s1", 1);
    const seq = (await r.inbox.stream("s1"))?.seq as number;
    await r.inbox.seen("a", "s1", seq);
    await until(() => r.run.activity().held.length === 1, "read");
    expect(r.run.activity().held).toEqual([s2]);
    expect(r.events.at(-1)).toEqual({ kind: "held", held: [s2] });
    await r.run.close();
  });

  test("one asked between turns stays open through the next turn's beginning", async () => {
    const r = await setup();
    await r.run.start();
    r.driver.emit({ kind: "approval", requestId: "r1", type: "permission" });
    await r.say();
    await r.active();
    expect(r.run.activity().approvals.map((a) => a.requestId)).toEqual(["r1"]);
    r.driver.emit({ kind: "exited" });
    await until(() => r.kinds().includes("turn_ended"), "ended");
    expect(r.run.activity().approvals).toEqual([]);
    await r.run.close();
  });

  test("stalled: how long the runtime was not heard, and what was heard last", async () => {
    const stalled = async (
      before: (r: Awaited<ReturnType<typeof setup>>) => void,
    ) => {
      const r = await setup({ watchdogMs: 40 });
      await r.run.start();
      await r.say();
      await r.active();
      await until(() => r.kinds().includes("turn_started"), "told");
      before(r);
      await until(() => r.kinds().includes("turn_ended"), "stalled");
      await r.run.close();
      const e = r.events.find((x) => x.kind === "stalled");
      return e?.kind === "stalled" ? e : undefined;
    };
    const never = await stalled(() => undefined);
    expect(never?.last).toBe("turn_started");
    expect(never?.quietMs).toBeGreaterThanOrEqual(35);
    expect(
      (await stalled((r) => r.driver.emit({ kind: "activity" })))?.last,
    ).toBe("activity");
    const answered = await stalled((r) => {
      r.driver.emit({ kind: "approval", requestId: "r1", type: "permission" });
      r.driver.emit({ kind: "approval_answered", requestId: "r1" });
    });
    expect(answered?.last).toBe("approval_answered");
  });

  test("idle work is there while it runs; one that throws at once is over at once", async () => {
    const r = await setup();
    let release = () => {};
    const seen: unknown[] = [];
    r.run.on((e) => {
      if (e.kind === "background")
        seen.push([e.state, r.run.activity().background?.name ?? null]);
    });
    await r.run.start();
    r.run.background(
      "index",
      () =>
        new Promise<void>((x) => {
          release = x;
        }),
    );
    await until(() => r.run.activity().background !== null, "running");
    release();
    await until(() => r.run.activity().background === null, "over");
    r.run.background("bad", () => {
      throw new Error("no");
    });
    await until(() => seen.length === 4, "both over");
    expect(seen).toEqual([
      ["started", "index"],
      ["ended", null],
      ["started", "bad"],
      ["ended", null],
    ]);
    expect(r.events).toContainEqual({ kind: "error", error: "no" });
    await r.run.close();
  });

  test("idle work cancelled: said so, listed until it stops, and the next one begins", async () => {
    const r = await setup();
    const told = () =>
      r.events.flatMap((e) => (e.kind === "background" ? [e] : []));
    let release = () => {};
    let aborted = false;
    await r.run.start();
    r.run.background("index", (signal) => {
      signal.addEventListener("abort", () => {
        aborted = true;
      });
      return new Promise<void>((x) => {
        release = x;
      });
    });
    let next = false;
    r.run.background("tidy", async () => {
      next = true;
    });
    await until(() => r.run.activity().background !== null, "running");
    const at = r.run.activity().background;
    if (!at) throw new Error("none");
    expect(at.cancellable).toBe(true);
    // Queued is not running; another of its name is not this one.
    expect(r.run.cancel({ name: "tidy" })).toBe("not_found");
    expect(r.run.cancel({ name: "index", startedAt: at.startedAt - 1 })).toBe(
      "not_found",
    );
    expect(r.run.cancel(at, { by: "p", reason: "no need" })).toBe("cancelled");
    expect(aborted).toBe(true);
    expect(r.run.activity().background).toEqual({
      name: "index",
      startedAt: at.startedAt,
      stopping: true,
    });
    expect(r.run.cancel(at, { by: "q" })).toBe("already_over");
    expect(next).toBe(false);
    release();
    await until(() => next, "the next");
    await until(() => r.run.activity().background === null, "over");
    expect(r.run.cancel(at)).toBe("already_over");
    expect(told()).toEqual([
      { kind: "background", name: "index", state: "started" },
      {
        kind: "background",
        name: "index",
        state: "cancelled",
        by: "p",
        reason: "no need",
      },
      { kind: "background", name: "index", state: "ended" },
      { kind: "background", name: "tidy", state: "started" },
      { kind: "background", name: "tidy", state: "ended" },
    ]);
    await r.run.close();
    expect(r.run.cancel(at)).toBe("not_found");
  });

  test("a turn due while cancelled idle work stops: it was not preempted, and is given its time", async () => {
    const r = await setup();
    let release = () => {};
    await r.run.start();
    r.run.background(
      "index",
      () =>
        new Promise<void>((x) => {
          release = x;
        }),
    );
    await until(() => r.run.activity().background !== null, "running");
    expect(r.run.cancel({ name: "index" })).toBe("cancelled");
    await r.say();
    await new Promise((done) => setTimeout(done, 30));
    expect(r.run.current()).toBeNull();
    release();
    await r.active();
    expect(
      r.events.flatMap((e) => (e.kind === "background" ? [e.state] : [])),
    ).toEqual(["started", "cancelled", "ended"]);
    await r.run.close();
  });

  test("idle work cancelled as it is told of never begins; preempted, it is over", async () => {
    const r = await setup();
    let began = 0;
    const got: string[] = [];
    r.run.on((e) => {
      if (e.kind === "background" && e.name === "one" && e.state === "started")
        got.push(r.run.cancel({ name: "one" }));
      if (e.kind === "background" && e.state === "preempted")
        got.push(r.run.cancel({ name: "two" }));
    });
    await r.run.start();
    r.run.background("one", async () => {
      began++;
    });
    r.run.background(
      "two",
      (signal) =>
        new Promise<void>((x) => {
          signal.addEventListener("abort", () => x());
        }),
    );
    await until(
      () => r.run.activity().background?.name === "two",
      "the second",
    );
    await r.say();
    await r.active();
    expect([began, got]).toEqual([0, ["cancelled", "already_over"]]);
    await r.run.close();
  });

  test("the runtime's own work cannot be cancelled: the driver has no way to", async () => {
    const r = await setup();
    await r.run.start();
    const task = { taskId: "t1" };
    expect(r.run.cancel(task)).toBe("not_found");
    r.driver.emit({ kind: "task_started", ...task, type: "shell" });
    expect(r.run.cancel(task, { by: "p" })).toBe("not_cancellable");
    expect(r.run.activity().tasks).toMatchObject([task]);
    r.driver.emit({ kind: "task_ended", ...task, status: "completed" });
    expect(r.run.cancel(task)).toBe("already_over");
    await r.run.close();
  });

  test("the runtime's work is cancelled where the driver can stop it; one it does not stop goes on", async () => {
    const r = await setup();
    const answers = [true, false, new Error("no such process")];
    Object.assign(r.driver, {
      stopTask: async (id: string) => {
        r.driver.stopped.push(id);
        const answer = answers.shift();
        if (answer instanceof Error) throw answer;
        return answer;
      },
    });
    await r.run.start();
    const told = () => r.events.filter((e) => e.kind === "task");
    r.driver.emit({ kind: "task_started", taskId: "t1", type: "shell" });
    const [task] = r.run.activity().tasks;
    if (!task) throw new Error("no task");
    expect(task.cancellable).toBe(true);
    expect(r.run.cancel(task, { by: "p", reason: "no need" })).toBe(
      "cancelled",
    );
    expect(r.driver.stopped).toEqual(["t1"]);
    // Asked, it runs until the runtime says that it ended.
    const { cancellable: _, ...rest } = task;
    expect(r.run.activity().tasks).toEqual([{ ...rest, stopping: true }]);
    expect(r.run.cancel(task)).toBe("already_over");
    r.driver.emit({ kind: "task_ended", taskId: "t1", status: "stopped" });
    expect(r.run.activity().tasks).toEqual([]);
    expect(r.run.cancel(task)).toBe("already_over");
    expect(told()).toEqual([
      { kind: "task", state: "started", taskId: "t1", type: "shell" },
      {
        kind: "task",
        state: "cancelled",
        taskId: "t1",
        by: "p",
        reason: "no need",
      },
      { kind: "task", state: "ended", taskId: "t1", status: "stopped" },
    ]);

    r.driver.emit({ kind: "task_started", taskId: "t2", title: "build" });
    for (const why of ["did not agree", "no such process"]) {
      r.events.length = 0;
      expect(r.run.cancel({ taskId: "t2" })).toBe("cancelled");
      await until(
        () => told().some((e) => e.state === "started"),
        "it goes on",
      );
      expect(told().at(-1)).toMatchObject({ taskId: "t2", title: "build" });
      expect(r.events.find((e) => e.kind === "error")).toMatchObject({
        error: expect.stringContaining(why),
      });
      expect(r.run.activity().tasks).toMatchObject([
        { taskId: "t2", cancellable: true },
      ]);
    }
    await r.run.close();
  });

  test("the runtime's work goes with its process, or with the session that is replaced", async () => {
    const lost = (r: Awaited<ReturnType<typeof setup>>) =>
      r.events.flatMap((e) =>
        e.kind === "task" && e.state === "ended" ? [[e.taskId, e.status]] : [],
      );
    // Between turns: the agent is told in a turn of its own.
    const sends: string[] = [];
    const idle = await setup({
      engine: { send: async (_c, m) => void sends.push(m.text) },
    });
    await idle.run.start();
    for (const taskId of ["t1", "t2"])
      idle.driver.emit({ kind: "task_started", taskId });
    idle.driver.emit({ kind: "exited", reason: "crash" });
    expect(idle.run.activity().tasks).toEqual([]);
    expect(lost(idle)).toEqual([
      ["t1", "lost"],
      ["t2", "lost"],
    ]);
    await until(() => sends.length === 1, "a turn about it");
    expect(sends[0]).toContain("t1: lost");
    await idle.run.close();

    // In a turn.
    const turn = await setup();
    await turn.run.start();
    await turn.say();
    await turn.active();
    turn.driver.emit({ kind: "task_started", taskId: "t3" });
    turn.driver.emit({ kind: "exited" });
    expect(lost(turn)).toEqual([["t3", "lost"]]);
    await turn.run.close();

    // A turn that does not stop in time takes the session with it.
    const stuck = await setup();
    stuck.driver.abortEnds = false;
    await stuck.run.start();
    await stuck.say();
    await stuck.active();
    stuck.driver.emit({ kind: "task_started", taskId: "t4" });
    await stuck.run.stop();
    expect(lost(stuck)).toEqual([]);
    await until(() => stuck.driver.closes === 1, "replaced");
    await until(() => lost(stuck).length === 1, "lost with it");
    expect(lost(stuck)).toEqual([["t4", "lost"]]);
    await stuck.run.close();
  });

  const nothing = {
    turn: null,
    next: null,
    held: [],
    approvals: [],
    tasks: [],
    background: null,
  };

  test("closed while it decides: what would be held is not said", async () => {
    const r = await setup({ wake: { quietMs: 60_000, maxWaitMs: 60_000 } });
    await r.run.start();
    let release = () => {};
    const released = new Promise<void>((done) => {
      release = done;
    });
    let looking = false;
    const list = r.inbox.list;
    r.inbox.list = async (...a) => {
      looking = true;
      await released;
      return list(...a);
    };
    await r.say();
    await until(() => looking, "a decision under way");
    await r.run.close();
    release();
    await new Promise((done) => setTimeout(done, 20));
    expect(r.events).toEqual([]);
    expect(r.run.activity()).toEqual(nothing);
  });

  test("closed by a listener: at `held` no turn is starting; at `turn_starting` it is not sent, and no more is said of it", async () => {
    for (const at of ["held", "turn_starting"] as const) {
      const sends: string[] = [];
      const r = await setup({
        engine: { send: async (_c, m) => void sends.push(m.text) },
      });
      const after: unknown[] = [];
      r.run.on((e) => {
        // `held` with nothing: the turn is about to begin.
        if (e.kind !== at || (e.kind === "held" && e.held.length > 0)) return;
        void r.run.close();
        after.push(r.run.activity());
      });
      await r.run.start();
      await r.say();
      await until(() => after.length > 0, `closed at ${at}`);
      await until(() => r.run.current() === null, "let go");
      await new Promise((done) => setTimeout(done, 20));
      expect(after).toEqual([nothing]);
      expect(r.run.activity()).toEqual(nothing);
      expect(sends).toEqual([]);
      expect(r.kinds()).toEqual(
        at === "held" ? ["held", "held"] : ["held", "held", "turn_starting"],
      );
    }
  });

  test("closed, it does nothing", async () => {
    const r = await setup();
    await r.run.start();
    await r.say();
    await r.active();
    await r.run.close();
    expect(r.run.activity().turn).toBeNull();
  });
});

describe("paused", () => {
  test("no turn begins, the running one is told of nothing new; it goes on from there when it is said, or at the next start", async () => {
    const store = memoryRunStore();
    let follow = true;
    const r = await setup({
      store,
      policies: [
        () => {
          if (!follow) return null;
          follow = false;
          return { note: "go on" };
        },
      ],
    });
    await r.run.start();
    await r.say("one");
    await r.active();
    r.run.pause(true);
    await r.say("two");
    await new Promise((d) => setTimeout(d, 30));
    expect(r.driver.steered).toEqual([]);
    r.run.pause(false);
    await until(() => r.driver.steered.length === 1, "told");
    r.run.pause(true);
    r.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => r.run.current() === null, "the end");
    await r.say("three");
    await new Promise((d) => setTimeout(d, 80));
    expect(r.run.current()).toBeNull();
    expect(r.run.activity().next?.reason).toBe("follow_up");
    expect(r.run.activity().due).toBeUndefined();
    // Its record has it for the next.
    await r.run.close();
    const next = createRun({
      reader: "a",
      conversation: "c",
      inbox: r.inbox,
      driver: r.driver,
      engine: { send: async () => undefined },
      policies: [],
      store,
      tickMs: 0,
    });
    next.pause(true);
    await next.start();
    await new Promise((d) => setTimeout(d, 30));
    expect(next.current()).toBeNull();
    next.pause(false);
    await until(() => next.current()?.reason === "follow_up", "goes on");
    await next.close();
  });

  test("idle work under way goes on, and one that waits does not begin", async () => {
    const r = await setup();
    await r.run.start();
    let end: () => void = () => undefined;
    const began: string[] = [];
    r.run.background("one", (signal) => {
      began.push("one");
      signal.addEventListener("abort", () => began.push("cut"));
      return new Promise<void>((d) => {
        end = d;
      });
    });
    r.run.background("two", async () => void began.push("two"));
    await until(() => began.length === 1, "one");
    r.run.pause(true);
    await r.say();
    await new Promise((d) => setTimeout(d, 80));
    end();
    await until(() => r.run.activity().background === null, "its end");
    await new Promise((d) => setTimeout(d, 20));
    expect(began).toEqual(["one"]);
    expect(r.run.current()).toBeNull();
    r.run.pause(false);
    await r.active();
    await r.run.close();
  });
});
