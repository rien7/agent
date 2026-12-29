import { describe, expect, test } from "bun:test";
import {
  createInbox,
  createMemoryStore,
  type Stream,
} from "@rien7/agent-inbox";
import {
  createRun,
  emptyWakeState,
  kvRunStore,
  type RunEvent,
  type RunOptions,
  type RunRecord,
  type Turn,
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
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

const S1: Stream = {
  id: "s1",
  kind: "chat",
  members: [
    { id: "p", kind: "person" },
    { id: "a", kind: "agent" },
  ],
  bindings: [],
};

/** Holds whoever passes until it is opened. */
const gate = () => {
  let open = () => {};
  const opened = new Promise<void>((r) => {
    open = r;
  });
  return { open: () => open(), opened };
};

/**
 * What outlives a process: the inbox, the run's record (as JSON, every
 * version of it kept) and the clock, which `boot` can be told to move on.
 */
async function world(first: RunRecord | null = null) {
  const inbox = createInbox({ store: createMemoryStore() });
  await inbox.saveStream(S1);
  const saves: string[] = first ? [JSON.stringify(first)] : [];
  const hooks: { put?: (r: RunRecord) => void } = {};
  const store = kvRunStore(
    {
      get: async () => {
        const last = saves.at(-1);
        return last === undefined ? undefined : JSON.parse(last);
      },
      put: async (_k, v) => {
        saves.push(JSON.stringify(v));
        hooks.put?.(v as RunRecord);
      },
    },
    "run",
  );
  let skew = 0;
  let boots = 0;
  const record = () => JSON.parse(saves.at(-1) ?? "null") as RunRecord | null;
  const boot = (options: Partial<RunOptions> = {}) => {
    const n = ++boots;
    let ids = 0;
    const driver = scriptedDriver();
    const sends: { id: string; text: string }[] = [];
    const events: RunEvent[] = [];
    const run = createRun({
      reader: "a",
      conversation: "c",
      inbox,
      driver,
      store,
      // What was shown is read once the runtime took the turn.
      source: { commit: async () => inbox.seen("a", "s1", 99) },
      noticeMs: 5,
      watchdogMs: 60_000,
      graceMs: 30,
      tickMs: 0,
      now: () => Date.now() + skew,
      id: () => `t${n}.${++ids}`,
      ...options,
      engine: {
        ...options.engine,
        send: async (c, m) => {
          await options.engine?.send(c, m);
          sends.push({ id: m.id, text: m.text });
        },
      },
      wake: { quietMs: 5, maxWaitMs: 20, ...options.wake },
    });
    run.on((e) => events.push(e));
    const active = () =>
      until(() => run.current()?.state === "active", "an active turn");
    const ended = (count = 1) =>
      until(
        () => events.filter((e) => e.kind === "turn_ended").length >= count,
        "a turn's end",
      );
    const closeAt = (kind: RunEvent["kind"]) =>
      run.on((e) => {
        if (e.kind === kind) void run.close();
      });
    return { run, driver, sends, events, active, ended, closeAt };
  };
  return {
    inbox,
    saves,
    hooks,
    record,
    boot,
    later: (ms: number) => {
      skew += ms;
    },
    say: (text = "hi") =>
      inbox.append("s1", { author: "p", body: { text } }, { basis: null }),
  };
}
type World = Awaited<ReturnType<typeof world>>;

/** A first process whose turn failed for a reason that passes: a resend is due in 30 s. */
async function failed(w: World, options: Partial<RunOptions> = {}) {
  const a = w.boot(options);
  await a.run.start();
  await w.say();
  await a.active();
  const id = a.run.current()?.id as string;
  a.driver.emit({
    kind: "turn_ended",
    outcome: "failed",
    failure: "overloaded",
  });
  await a.ended();
  return { ...a, id };
}

const old: Turn = {
  id: "t-old",
  focus: ["s1"],
  reason: "person",
  attempt: 1,
  startedAt: 0,
  state: "active",
  read: [{ stream: "s1", from: 1, to: 3 }],
};

describe("what comes next outlives the process", () => {
  test("a resend waiting out its backoff: due meanwhile, it goes at once, and once", async () => {
    const w = await world();
    const a = await failed(w);
    const next = a.run.activity().next;
    expect(next).toMatchObject({ id: a.id, reason: "person", attempt: 2 });
    await a.run.close();
    w.later(30_000);

    const b = w.boot();
    await b.run.start();
    await until(() => b.sends.length === 1, "resent");
    expect(b.sends[0]?.id).toBe(a.id);
    await b.active();
    expect(b.run.current()).toMatchObject({ reason: "person", attempt: 2 });
    await until(() => w.record()?.turn?.state === "active", "saved");
    expect(w.record()?.next).toBeUndefined();
    b.driver.emit({ kind: "turn_ended", outcome: "aborted" });
    await b.ended();
    await b.run.close();

    // Done with: the next process has nothing to do.
    const c = w.boot();
    await c.run.start();
    await sleep(30);
    expect(c.sends).toEqual([]);
    expect(c.run.activity().next).toBeNull();
    await c.run.close();
  });

  test("a resend due later waits for its time, shown as it was, and what comes in waits behind it", async () => {
    const w = await world();
    const a = await failed(w);
    const next = a.run.activity().next;
    await a.run.close();
    w.later(29_000);

    const b = w.boot();
    await b.run.start();
    expect(b.run.activity().next).toEqual(next);
    expect(b.events).toEqual([
      {
        kind: "recovered",
        turn: expect.objectContaining({ id: a.id, attempt: 2 }),
        action: "restored",
      },
    ]);
    await w.say("more");
    await sleep(40);
    expect(b.sends).toEqual([]);
    expect(b.run.activity().next).toEqual(next);
    await until(() => b.sends.length === 1, "its time");
    expect(b.sends[0]?.id).toBe(a.id);
    await b.run.close();
  });

  test("a policy's follow-up: the answer reminder", async () => {
    const w = await world();
    const a = w.boot();
    // Due at once, so it is pending only until the loop goes on.
    a.closeAt("turn_ended");
    await a.run.start();
    await w.say();
    await a.active();
    const parent = a.run.current()?.id as string;
    a.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await a.ended();
    await sleep(20);
    expect(a.sends).toHaveLength(1);

    const b = w.boot();
    await b.run.start();
    await until(() => b.sends.length === 1, "reminded");
    expect(b.sends[0]?.text).toContain("without a reply in inbox:stream/s1");
    await b.active();
    expect(b.run.current()).toMatchObject({
      reason: "follow_up",
      focus: ["s1"],
      parent,
    });
    // It is the reminder: it is not reminded of again.
    b.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await b.ended();
    await sleep(20);
    expect(b.sends).toHaveLength(1);
    await b.run.close();
  });

  test("a recovery closed before it began is done by the process after, as the same attempt", async () => {
    const w = await world({ turn: old, wake: emptyWakeState() });
    const a = w.boot();
    a.closeAt("recovered");
    await a.run.start();
    await sleep(20);
    expect(a.sends).toEqual([]);

    const b = w.boot();
    await b.run.start();
    await until(() => b.sends.length === 1, "recovered");
    expect(b.sends[0]?.id).toBe("t-old");
    await b.active();
    expect(b.run.current()).toMatchObject({ reason: "recover", attempt: 2 });
    expect(b.run.scope()?.read).toEqual(old.read as never);
    await b.run.close();
  });

  test("a record without it loads as before", async () => {
    const w = await world({ turn: null, wake: emptyWakeState() });
    const a = w.boot();
    await a.run.start();
    await sleep(20);
    expect(a.run.activity().next).toBeNull();
    expect(a.events).toEqual([]);
    expect(a.sends).toEqual([]);
    expect(w.record()).toEqual({ turn: null, wake: emptyWakeState() });
    await a.run.close();
  });
});

describe("neither lost nor doubled, wherever the process stops", () => {
  test("it is kept in the save of the turn's end, until it is handed to the runtime", async () => {
    const w = await world();
    const a = await failed(w, {
      policies: [
        (e) => (e.outcome === "failed" ? { resend: true, delayMs: 1 } : null),
      ],
    });
    await until(() => a.sends.length === 2, "resent");
    await until(() => w.record()?.turn?.state === "active", "taken");
    await a.run.close();
    const seen = w.saves
      .map((s) => JSON.parse(s) as RunRecord)
      .map((r) => [
        r.turn ? `${r.turn.state} ${r.turn.attempt}` : null,
        r.next ? r.next.turn.attempt : null,
      ]);
    expect(seen).toEqual([
      ["starting 1", null],
      ["active 1", null],
      [null, 2],
      ["starting 2", 2],
      ["starting 2", null],
      ["active 2", null],
    ]);
  });

  test("closed while the session opens for it: still to come, and then done once", async () => {
    for (const kind of ["resend", "follow_up", "recover"] as const) {
      const w = await world(
        kind === "recover" ? { turn: old, wake: emptyWakeState() } : null,
      );
      const g = gate();
      let opens = 0;
      const a = w.boot({
        policies: [
          () => (kind === "resend" ? { resend: true } : { note: "go on" }),
        ],
        engine: {
          send: async () => undefined,
          open: async () => {
            if (++opens === (kind === "recover" ? 1 : 2)) await g.opened;
          },
        },
      });
      await a.run.start();
      if (kind !== "recover") {
        await w.say();
        await a.active();
        a.driver.emit({ kind: "turn_ended", outcome: "completed" });
      }
      await until(
        () => opens === (kind === "recover" ? 1 : 2),
        `${kind}: opening`,
      );
      const id = a.run.current()?.id as string;
      const sent = a.sends.length;
      await a.run.close();
      g.open();
      await until(() => a.run.current() === null, `${kind}: let go`);
      expect(a.sends).toHaveLength(sent);

      const b = w.boot({ policies: [] });
      await b.run.start();
      await until(() => b.sends.length === 1, `${kind}: done`);
      expect(b.sends[0]?.id).toBe(id);
      expect(
        b.events.flatMap((e) => (e.kind === "recovered" ? [e.action] : [])),
      ).toEqual(["restored"]);
      await b.active();
      b.driver.emit({ kind: "turn_ended", outcome: "completed" });
      await b.ended();
      await sleep(20);
      expect(b.sends).toHaveLength(1);
      await b.run.close();
    }
  });

  test("closed while the hand-over is being saved: not sent, so still to come", async () => {
    const w = await world({ turn: old, wake: emptyWakeState() });
    const a = w.boot();
    let handing = 0;
    w.hooks.put = (r) => {
      if (r.turn?.state !== "starting" || r.next) return;
      handing++;
      void a.run.close();
    };
    await a.run.start();
    await until(() => handing === 1, "handing over");
    await until(() => a.run.current() === null, "let go");
    expect(a.sends).toEqual([]);
    expect(w.record()).toMatchObject({
      turn: null,
      next: { turn: { id: "t-old", attempt: 2 } },
    });
  });

  test("a resend the runtime may have taken before a crash is not sent again", async () => {
    const w = await world();
    const a = await failed(w);
    await a.run.close();
    w.later(30_000);
    const g = gate();
    let sending = false;
    const b = w.boot({
      engine: {
        send: async () => {
          sending = true;
          await g.opened;
        },
      },
    });
    await b.run.start();
    await until(() => sending, "being sent");
    // The process dies here: the runtime has it, nothing was confirmed.
    const left = await world(w.record());
    await b.run.close();
    g.open();
    const c = left.boot();
    left.later(60_000);
    await c.run.start();
    await sleep(30);
    expect(c.sends).toEqual([]);
    expect(c.events.map((e) => e.kind === "recovered" && e.action)).toEqual([
      "dropped",
    ]);
    expect(c.run.activity().next).toBeNull();
    await c.run.close();
  });

  test("while a turn's end is being settled, its record stays and nothing else begins", async () => {
    const w = await world();
    const g = gate();
    let settling = false;
    const a = w.boot({
      engine: {
        send: async () => undefined,
        idle: async () => {
          settling = true;
          await g.opened;
        },
      },
    });
    await a.run.start();
    await w.say();
    await a.active();
    const id = a.run.current()?.id as string;
    a.driver.emit({
      kind: "turn_ended",
      outcome: "failed",
      failure: "overloaded",
    });
    await until(() => settling, "settling");
    const before = w.saves.length;
    a.driver.emit({ kind: "task_started", taskId: "k1" });
    await until(() => w.saves.length > before, "saved meanwhile");
    // Not yet known what follows: a crash now finds the turn, not nothing.
    expect(w.record()?.turn?.id).toBe(id);
    await w.say("more");
    await sleep(40);
    expect(a.sends).toHaveLength(1);
    g.open();
    await a.ended();
    expect(w.record()).toMatchObject({
      turn: null,
      next: { turn: { id, attempt: 2 } },
    });
    await a.run.close();
  });

  test("a turn the runtime begins meanwhile does not cost it", async () => {
    const w = await world();
    const a = await failed(w);
    a.driver.emit({ kind: "runtime_turn" });
    await until(() => w.record()?.turn?.native === true, "saved");
    await a.run.close();
    w.later(30_000);
    const b = w.boot();
    await b.run.start();
    await until(() => b.sends.length === 1, "resent");
    expect(b.sends[0]?.id).toBe(a.id);
    expect(
      b.events.flatMap((e) => (e.kind === "recovered" ? [e.action] : [])),
    ).toEqual(["dropped", "restored"]);
    await b.run.close();
  });

  for (const kind of ["follow_up", "resend"] as const)
    test(`work that ended is still owed in the save of the hand-over (${kind})`, async () => {
      const w = await world();
      let atSend: RunRecord | null = null;
      const a = w.boot({
        policies: [
          (e) =>
            e.turn.reason === "follow_up" || e.turn.attempt > 1
              ? null
              : kind === "resend"
                ? { resend: true, delayMs: 30 }
                : { note: "go on", delayMs: 30 },
        ],
        engine: {
          send: async () => {
            atSend = w.record();
          },
        },
      });
      await a.run.start();
      await w.say();
      await a.active();
      a.driver.emit({ kind: "task_started", taskId: "k1" });
      a.driver.emit({ kind: "turn_ended", outcome: "completed" });
      await a.ended();
      a.driver.emit({ kind: "task_ended", taskId: "k1", status: "completed" });
      await until(() => a.sends.length === 2, "sent");
      const record = atSend as RunRecord | null;
      expect(record?.turn?.state).toBe("starting");
      expect(record?.next).toBeUndefined();
      expect(record?.owed?.ended).toEqual([
        { taskId: "k1", status: "completed" },
      ]);
      // A follow-up tells it, so it is paid once taken; a resend is the recorded text again.
      const told = kind === "follow_up";
      expect(a.sends[1]?.text.includes("k1: completed")).toBe(told);
      await until(() => w.record()?.turn?.state === "active", "taken");
      expect(w.record()?.owed === undefined).toBe(told);
      await a.run.close();
    });
});
