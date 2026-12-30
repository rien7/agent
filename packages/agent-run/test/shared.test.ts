import { describe, expect, test } from "bun:test";
import {
  createInbox,
  createMemoryStore,
  type Stream,
} from "@rien7/agent-inbox";
import {
  createRun,
  emptyWakeState,
  memoryRunStore,
  type RunOptions,
  type RunRecord,
  type RunStore,
  retryTransient,
  type ScreenItem,
  type WakeCounts,
  wakeCounts,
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

const T0 = Date.parse("2026-12-25T10:00:00.000Z");

describe("wakes counted together", () => {
  test("each has its own and all others', in order; its own state is as it was", () => {
    const c = wakeCounts();
    const own = { ...emptyWakeState(), autoWakes: [T0 + 2], agentWakes: [T0] };
    expect(c.counted("x", own)).toBe(own);
    c.used("x", own);
    c.used("y", { autoWakes: [T0 + 1, T0 + 3] });
    c.used("z", { autoWakes: [], agentWakes: [T0 - 1] });
    expect(c.counted("x", own)).toMatchObject({
      autoWakes: [T0 + 1, T0 + 2, T0 + 3],
      agentWakes: [T0 - 1, T0],
    });
    expect(own.autoWakes).toEqual([T0 + 2]);
    // Said again, it is in place of what was said; that there are fewer is told.
    const freed: string[] = [];
    const off = c.onFreed((run) => freed.push(run));
    c.used("x", { autoWakes: [T0 + 2, T0 + 5], agentWakes: [T0] });
    c.used("y", { autoWakes: [] });
    off();
    c.used("x", own);
    expect(freed).toEqual(["y"]);
    expect(c.counted("x", own)).toMatchObject({
      autoWakes: [T0 + 2],
      agentWakes: [T0 - 1, T0],
    });
  });

  test("one that goes as another comes is told as well", () => {
    const c = wakeCounts();
    const freed: string[] = [];
    c.onFreed((run) => freed.push(run));
    // One of an hour ago, with one set aside; then that is given back.
    c.used("x", { autoWakes: [T0] });
    c.used("x", { autoWakes: [T0 + 3_600_001] });
    expect(freed).toEqual(["x"]);
    c.used("x", { autoWakes: [T0] });
    expect(freed).toEqual(["x", "x"]);
    c.used("x", { autoWakes: [T0, T0] });
    expect(freed).toHaveLength(2);
    c.used("x", { autoWakes: [T0] });
    expect(freed).toHaveLength(3);
    // The same for those of agents; what is said again is no news.
    c.used("x", { autoWakes: [T0], agentWakes: [T0] });
    c.used("x", { autoWakes: [T0], agentWakes: [T0] });
    expect(freed).toHaveLength(3);
    c.used("x", { autoWakes: [T0], agentWakes: [T0 + 1] });
    expect(freed).toHaveLength(4);
  });

  async function runs(
    counts: WakeCounts | undefined,
    options: (id: string) => Partial<RunOptions> = () => ({}),
    ids = ["x", "y"],
  ) {
    const inbox = createInbox({ store: createMemoryStore() });
    const all: {
      id: string;
      run: ReturnType<typeof createRun>;
      driver: ReturnType<typeof scriptedDriver>;
    }[] = [];
    for (const id of ids) {
      const stream: Stream = {
        id: `s-${id}`,
        kind: "job",
        members: [
          { id: "p", kind: "person" },
          { id: `a-${id}`, kind: "agent" },
        ],
        bindings: [],
      };
      await inbox.saveStream(stream);
      const driver = scriptedDriver();
      const o = options(id);
      const run = createRun({
        reader: `a-${id}`,
        conversation: id,
        inbox,
        driver,
        engine: { send: async () => undefined },
        policies: [],
        tickMs: 0,
        ...(counts ? { counts } : {}),
        ...o,
        wake: { autoPerHour: 1, classify: () => "auto", ...o.wake },
      });
      all.push({ id, run, driver });
    }
    const say = (id: string) =>
      inbox.append(
        `s-${id}`,
        { author: "p", body: { text: "hi" } },
        { basis: null },
      );
    const awake = () => all.filter((r) => r.run.current()).map((r) => r.id);
    const holds = () =>
      all.flatMap((r) =>
        r.run.activity().held.map((h) => [r.id, h.by] as const),
      );
    const close = () => Promise.all(all.map((r) => r.run.close()));
    return { all, say, awake, holds, close, inbox };
  }

  test("two that decide at once do not both take the last one", async () => {
    const r = await runs(wakeCounts());
    await Promise.all([r.say("x"), r.say("y")]);
    await Promise.all(r.all.map((x) => x.run.start()));
    await until(
      () => r.awake().length === 1 && r.holds().length === 1,
      "one awake, one held",
    );
    const [first] = r.awake();
    expect(r.holds()).toEqual([[first === "x" ? "y" : "x", "auto_rate"]]);
    await r.close();
    // Each for itself, both are.
    const own = await runs(undefined);
    await Promise.all([own.say("x"), own.say("y")]);
    await Promise.all(own.all.map((x) => x.run.start()));
    await until(() => own.awake().length === 2, "both");
    await own.close();
  });

  test("what a run did before a restart counts, by its record; so does that of one that does not run", async () => {
    const wake = { ...emptyWakeState(), autoWakes: [Date.now() - 1000] };
    const store = memoryRunStore();
    await store.put({ turn: null, wake });
    const r = await runs(wakeCounts(), (id) => (id === "x" ? { store } : {}));
    for (const x of r.all) await x.run.start();
    await r.say("y");
    await until(() => r.holds().length === 1, "held");
    expect(r.holds()).toEqual([["y", "auto_rate"]]);
    await r.close();

    const counts = wakeCounts();
    counts.used("away", wake);
    const o = await runs(counts, undefined, ["y"]);
    await o.all[0]?.run.start();
    await o.say("y");
    await until(() => o.holds().length === 1, "held by the one away");
    await o.close();
  });

  test("an entry that comes while the record is read waits for it: what the host said of the run stands", async () => {
    const wake = { ...emptyWakeState(), autoWakes: [Date.now() - 1000] };
    const inner = memoryRunStore();
    await inner.put({ turn: null, wake });
    let read: () => void = () => undefined;
    const gate = new Promise<void>((r) => {
      read = r;
    });
    const store: RunStore = {
      get: async () => {
        await gate;
        return inner.get();
      },
      put: (rec) => inner.put(rec),
    };
    const counts = wakeCounts();
    counts.used("x", wake);
    const freed: string[] = [];
    counts.onFreed((run) => freed.push(run));
    const r = await runs(counts, () => ({ store }), ["x"]);
    const started = r.all[0]?.run.start();
    await r.say("x");
    await new Promise((ok) => setTimeout(ok, 20));
    expect(r.awake()).toEqual([]);
    expect(counts.counted("y", emptyWakeState()).autoWakes).toEqual(
      wake.autoWakes,
    );
    // It is not known yet what follows.
    expect(r.all[0]?.run.activity().due).toBeDefined();
    read();
    await started;
    await until(() => r.holds().length === 1, "decided with its record");
    expect(r.holds()).toEqual([["x", "auto_rate"]]);
    expect(freed).toEqual([]);
    await r.close();
  });

  test("a start whose record cannot be read can be tried again", async () => {
    const inner = memoryRunStore();
    let fails = true;
    const store: RunStore = {
      get: async () => {
        if (fails) throw new Error("gone");
        return inner.get();
      },
      put: (rec) => inner.put(rec),
    };
    const r = await runs(wakeCounts(), () => ({ store }), ["x"]);
    const run = r.all[0]?.run;
    await expect(run?.start()).rejects.toThrow("gone");
    await r.say("x");
    expect(run?.activity().due).toBeUndefined();
    fails = false;
    await run?.start();
    await until(() => r.awake().length === 1, "awake");
    await r.close();
  });

  test("one whose record is read and cannot be stored starts when tried again, and tells what it took up once", async () => {
    const inner = memoryRunStore();
    await inner.put({
      turn: {
        id: "t",
        focus: ["s-x"],
        reason: "auto",
        attempt: 1,
        startedAt: T0,
        state: "active",
      },
      wake: emptyWakeState(),
      tasks: { job: { startedAt: T0 } },
    } as RunRecord);
    let fails = true;
    const store: RunStore = {
      get: () => inner.get(),
      put: async (rec) => {
        if (fails) throw new Error("full");
        await inner.put(rec);
      },
    };
    const r = await runs(wakeCounts(), () => ({ store }), ["x"]);
    const run = r.all[0]?.run as ReturnType<typeof createRun>;
    const told: string[] = [];
    run.on((e) => {
      if (e.kind === "recovered") told.push(e.action);
      if (e.kind === "task") told.push(`${e.taskId} ${e.state}`);
    });
    await expect(run.start()).rejects.toThrow("full");
    expect(run.activity()).toMatchObject({ turn: null, next: null });
    expect(told).toEqual([]);
    fails = false;
    await run.start();
    await until(() => run.current() !== null, "the turn is sent again");
    expect(run.current()).toMatchObject({ reason: "recover", attempt: 2 });
    expect(told).toEqual(["job ended", "resend"]);
    await r.close();
  });

  test("one closed while its record is read stays closed: it hears nothing and writes nothing", async () => {
    for (const fails of [false, true]) {
      const kept = { turn: null, wake: emptyWakeState() };
      let read: () => void = () => undefined;
      const gate = new Promise<void>((ok) => {
        read = ok;
      });
      let puts = 0;
      const store: RunStore = {
        get: async () => {
          await gate;
          if (fails) throw new Error("gone");
          return kept;
        },
        put: async () => {
          puts++;
        },
      };
      const r = await runs(wakeCounts(), () => ({ store }), ["x"]);
      const run = r.all[0]?.run as ReturnType<typeof createRun>;
      const first = run.start().then(
        () => "ok",
        () => "failed",
      );
      await run.close();
      read();
      expect(await first).toBe(fails ? "failed" : "ok");
      await run.start();
      await r.say("x");
      await new Promise((ok) => setTimeout(ok, 10));
      expect(puts).toBe(0);
      expect(run.current()).toBeNull();
    }
  });

  for (const screened of [false, true])
    test(`a run closed before its ${screened ? "screened " : ""}wake began has not used one`, async () => {
      const counts = wakeCounts();
      const r = await runs(
        counts,
        () =>
          screened
            ? {
                wake: { classify: () => "screen", screenWindowMs: 1 },
                screen: async (items: readonly ScreenItem[]) =>
                  items.map(() => "wake" as const),
              }
            : {},
        ["x"],
      );
      const run = r.all[0]?.run as ReturnType<typeof createRun>;
      const told: string[] = [];
      run.on((e) => {
        if (e.kind === "background") told.push(e.state);
      });
      await run.start();
      let end: () => void = () => undefined;
      run.background(
        "work",
        () =>
          new Promise((ok) => {
            end = ok;
          }),
      );
      await until(() => told.includes("started"), "idle work");
      await r.say("x");
      await until(() => told.includes("preempted"), "about to wake");
      const used = () => counts.counted("y", emptyWakeState()).autoWakes;
      expect(used()).toHaveLength(1);
      await run.close();
      end();
      await until(() => used().length === 0, "given back");
      await new Promise((ok) => setTimeout(ok, 10));
      expect(used()).toEqual([]);
      expect(run.current()).toBeNull();
    });

  test("a screen that wakes nobody gives back what was set aside for it", async () => {
    let decide: (v: "skip") => void = () => undefined;
    const verdict = new Promise<"skip">((r) => {
      decide = r;
    });
    const r = await runs(wakeCounts(), (id) =>
      id === "x"
        ? {
            wake: { classify: () => "screen", screenWindowMs: 1 },
            // A failure would show as a wake.
            screenOnError: "wake",
            screen: async (items: readonly ScreenItem[]) => {
              const v = await verdict;
              return items.map(() => v);
            },
          }
        : {},
    );
    for (const x of r.all) await x.run.start();
    await r.say("x");
    await until(() => r.holds().some(([, by]) => by === "screening"), "asked");
    await r.say("y");
    await until(() => r.holds().some(([id]) => id === "y"), "held meanwhile");
    decide("skip");
    await until(() => r.holds().every(([id]) => id !== "x"), "screened");
    // By itself, and not when the hour is over.
    await until(() => r.awake().includes("y"), "y wakes");
    await r.close();
  });
});

describe("when it decides again", () => {
  async function one(options: Partial<RunOptions> = {}) {
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream({
      id: "s",
      kind: "chat",
      members: [
        { id: "p", kind: "person" },
        { id: "a", kind: "agent" },
      ],
      bindings: [],
    });
    const driver = scriptedDriver();
    const run = createRun({
      reader: "a",
      conversation: "c",
      inbox,
      driver,
      engine: { send: async () => undefined },
      policies: [],
      tickMs: 0,
      ...options,
    });
    const say = () =>
      inbox.append("s", { author: "p", body: { text: "hi" } }, { basis: null });
    return { inbox, driver, run, say };
  }

  test("nothing due, then deciding, then the end of the burst, then a turn", async () => {
    const r = await one({ wake: { quietMs: 60, maxWaitMs: 60 } });
    expect(r.run.activity().due).toBeUndefined();
    await r.run.start();
    await until(() => r.run.activity().due === undefined, "settled");
    await r.say();
    // It is not known yet what follows, and that is not "nothing".
    const at = r.run.activity().due;
    expect(at).toBeDefined();
    await until(() => r.run.activity().held.length === 1, "held");
    const { due, held } = r.run.activity();
    expect(due).toBe(held[0]?.until as number);
    await until(() => r.run.current()?.state === "active", "a turn");
    expect(r.run.activity().due).toBeUndefined();
    await r.inbox.read("a", "s");
    r.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => r.run.activity().turn === null, "ended");
    await until(() => r.run.activity().due === undefined, "nothing left");
    await r.run.close();
    expect(r.run.activity().due).toBeUndefined();
  });

  test("a turn that is to come has its time; a listener that hears what is held finds it there", async () => {
    const r = await one({
      wake: { quietMs: 30, maxWaitMs: 30 },
      policies: [retryTransient({ backoffMs: [60_000] })],
    });
    const heard: boolean[] = [];
    r.run.on((e) => {
      if (e.kind === "held" && e.held[0])
        heard.push(r.run.activity().due === e.held[0].until);
    });
    await r.run.start();
    await r.say();
    await until(() => r.run.current()?.state === "active", "a turn");
    expect(heard).toEqual([true]);
    r.driver.emit({
      kind: "turn_ended",
      outcome: "failed",
      failure: "overloaded",
    });
    await until(() => r.run.activity().next !== null, "to be sent again");
    const { next, due } = r.run.activity();
    expect(due).toBe(next?.at as number);
    expect(due).toBeGreaterThan(Date.now() + 30_000);
    await r.run.close();
  });

  test("what cannot be decided is not deciding for ever", async () => {
    const r = await one();
    const { list } = r.inbox;
    r.inbox.list = async () => {
      throw new Error("gone");
    };
    const errors: string[] = [];
    r.run.on((e) => {
      if (e.kind === "error") errors.push(e.error);
    });
    await r.run.start();
    await until(() => errors.length > 0, "told");
    await until(() => r.run.activity().due === undefined, "not due");
    r.inbox.list = list;
    await r.run.close();
  });
});
