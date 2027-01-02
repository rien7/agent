import { describe, expect, test } from "bun:test";
import type { RunEvent, Turn } from "@rien7/agent-run";
import type { ToolEvent } from "@rien7/agent-tools";
import { type KeyValue, kitDefaults, memoryKv } from "../src/index.ts";
import { createJournal, type JournalOptions } from "../src/journal.ts";

/** A store that counts its writes by key. */
function counted(kv: KeyValue = memoryKv()) {
  const writes: string[] = [];
  const store: KeyValue = {
    ...kv,
    put: (k, v) => {
      writes.push(v === undefined ? `-${k}` : k);
      return kv.put(k, v);
    },
    update: (k, fn) => {
      writes.push(k);
      return kv.update(k, fn);
    },
  };
  return { kv: store, writes };
}

/** A timer the test lets go. */
function clock() {
  const due = new Set<{ ms: number; fn: () => void }>();
  return {
    due,
    after: (ms: number, fn: () => void) => {
      const t = { ms, fn };
      due.add(t);
      return () => void due.delete(t);
    },
    fire() {
      for (const t of [...due]) {
        due.delete(t);
        t.fn();
      }
    },
  };
}

const turn = (id: string, over: Partial<Turn> = {}): Turn => ({
  id,
  focus: ["s1"],
  reason: "person",
  attempt: 1,
  startedAt: 0,
  state: "active",
  ...over,
});
const started = (id: string, over: Partial<Turn> = {}) =>
  ({ kind: "turn_started", turn: turn(id, over) }) as RunEvent;
const ended = (id: string, next: unknown = null) =>
  ({
    kind: "turn_ended",
    end: { turn: turn(id), outcome: "completed", ms: 5 },
    next,
  }) as unknown as RunEvent;
const called = (tool = "t") =>
  ({
    kind: "ended",
    at: 0,
    tool,
    outcome: "ok",
    summary: "",
    ms: 1,
  }) as unknown as ToolEvent;
const at = (id: string) =>
  ({ turn: id }) as unknown as Parameters<
    ReturnType<typeof createJournal>["tool"]
  >[1];

function rig(o: JournalOptions = {}, kv?: KeyValue) {
  const store = counted(kv);
  const time = clock();
  const j = createJournal(store.kv, { after: time.after, ...o });
  return { ...store, time, j };
}

describe("when the journal is stored", () => {
  test("a turn that ended before it started (its session would not open) is kept with why; an unknown one that ran is not", async () => {
    const r = rig();
    r.j.run({
      kind: "turn_ended",
      end: {
        turn: turn("t0", { state: "starting" }),
        outcome: "failed",
        failure: "refused",
        reason: "mcpServers: refused",
        ms: 0,
      },
      next: null,
    } as unknown as RunEvent);
    // One that ran, but not in this journal's memory (another process began it): nothing to say of it.
    r.j.run(ended("t9"));
    await r.j.flush();
    const list = await r.j.list();
    expect(list.map((t) => t.turn)).toEqual(["t0"]);
    expect(list[0]).toMatchObject({
      outcome: "failed",
      failure: "refused",
      why: "mcpServers: refused",
      focus: ["s1"],
      steps: [],
    });
    expect(list[0]?.endedAt).toBeDefined();
  });

  test("a turn of many steps: its start, its steps together, its end; the index once", async () => {
    const r = rig();
    r.j.run(started("t1"));
    await r.j.flush();
    expect(r.writes).toEqual(["index", "turn/t1"]);
    for (let i = 0; i < 40; i++) r.j.tool(called(), at("t1"));
    // One timer, from the first of them.
    expect([...r.time.due].map((t) => t.ms)).toEqual([
      kitDefaults.journal.flushMs,
    ]);
    expect(r.writes).toHaveLength(2);
    r.time.fire();
    await r.j.flush();
    expect(r.writes).toEqual(["index", "turn/t1", "turn/t1"]);
    r.j.tool(called("last"), at("t1"));
    r.j.run(ended("t1"));
    await r.j.flush();
    // The end takes the step along.
    expect(r.writes).toEqual(["index", "turn/t1", "turn/t1", "turn/t1"]);
    const stored = (await r.kv.get("turn/t1")) as { steps: unknown[] };
    expect(stored.steps).toHaveLength(41);
    expect(stored).toMatchObject({ outcome: "completed" });
  });

  test("a step whose result was cut keeps how long it was; one that was not, nothing", async () => {
    const r = rig();
    r.j.run(started("t1"));
    r.j.tool(
      {
        ...(called("big") as object),
        cut: { chars: 90_000, at: "/x" },
      } as ToolEvent,
      at("t1"),
    );
    r.j.tool(called("small"), at("t1"));
    r.j.run(ended("t1"));
    await r.j.flush();
    const steps = (await r.j.get("t1"))?.steps ?? [];
    expect(steps[0]).toMatchObject({ tool: "big", cut: 90_000 });
    expect(steps[1]).not.toHaveProperty("cut");
  });

  test("reading has the steps not stored yet; a crash leaves the turn listed without them", async () => {
    const kv = memoryKv();
    const r = rig({}, kv);
    r.j.run(started("t1"));
    await r.j.flush();
    r.j.tool(called(), at("t1"));
    expect((await r.j.list())[0]?.steps).toHaveLength(1);
    expect((await r.j.get("t1"))?.steps).toHaveLength(1);
    // Another process, as after a crash.
    const [found] = await createJournal(kv).list();
    expect(found).toMatchObject({ turn: "t1", steps: [] });
    expect(found?.endedAt).toBeUndefined();
    // Nobody runs it any more; the one that does knows so.
    expect(found?.abandoned).toBe(true);
    expect(await r.j.get("t1")).not.toHaveProperty("abandoned");
  });

  test("closing stores what is left, and what comes after it at once", async () => {
    const r = rig();
    r.j.run(started("t1"));
    r.j.tool(called(), at("t1"));
    await r.j.close();
    expect(r.time.due.size).toBe(0);
    expect(await r.kv.get("turn/t1")).toMatchObject({ steps: [{}] });
    r.j.tool(called(), at("t1"));
    expect(r.time.due.size).toBe(0);
    await r.j.flush();
    expect(await r.kv.get("turn/t1")).toMatchObject({ steps: [{}, {}] });
  });

  test("flushMs 0 stores each step at once", async () => {
    const r = rig({ flushMs: 0 });
    r.j.run(started("t1"));
    r.j.tool(called(), at("t1"));
    r.j.tool(called(), at("t1"));
    await r.j.flush();
    expect(r.writes).toEqual(["index", "turn/t1", "turn/t1", "turn/t1"]);
  });

  test("a resend goes on in the same record, as the newest", async () => {
    const r = rig();
    r.j.run(started("t1"));
    r.j.tool(called(), at("t1"));
    r.j.run(ended("t1", { resend: true, delayMs: 1 }));
    r.j.run(started("t2"));
    r.j.run(ended("t2"));
    r.j.run(started("t1", { attempt: 2 }));
    r.j.tool(called(), at("t1"));
    r.j.run(ended("t1"));
    const list = await r.j.list();
    expect(list.map((x) => [x.turn, x.attempt, x.steps.length])).toEqual([
      ["t1", 2, 2],
      ["t2", 1, 0],
    ]);
  });
});

describe("what the journal keeps", () => {
  test("the newest `keep` turns; the records of the others go too", async () => {
    const r = rig({ keep: 2 });
    for (const id of ["t1", "t2", "t3", "t4"]) {
      r.j.run(started(id));
      r.j.run(ended(id));
    }
    expect((await r.j.list()).map((x) => x.turn)).toEqual(["t4", "t3"]);
    expect((await r.kv.list("turn/")).map((x) => x.key).sort()).toEqual([
      "turn/t3",
      "turn/t4",
    ]);
    const none = rig({ keep: 0 });
    none.j.run(started("t1"));
    none.j.run(ended("t1"));
    none.j.run({ kind: "screened", results: [] });
    await none.j.flush();
    expect(await none.kv.list("")).toEqual([]);
  });

  test("two that write at once lose none of each other's turns or screenings", async () => {
    const kv = memoryKv();
    const all = [rig({}, kv), rig({}, kv), rig({}, kv)];
    all.forEach((r, n) => {
      for (let i = 0; i < 8; i++) {
        r.j.run(started(`w${n}-${i}`));
        r.j.run({ kind: "screened", results: [] });
        r.j.run(ended(`w${n}-${i}`));
      }
    });
    await Promise.all(all.map((r) => r.j.flush()));
    const reader = createJournal(kv);
    expect(await reader.list()).toHaveLength(24);
    expect(await reader.screens()).toHaveLength(24);
  });

  test("a turn whose start was not stored is in the index at its end", async () => {
    const kv = memoryKv();
    let down = true;
    const r = rig(
      {},
      {
        ...kv,
        update: (k, fn) =>
          down ? Promise.reject(new Error("down")) : kv.update(k, fn),
      },
    );
    r.j.run(started("t1"));
    await r.j.flush();
    down = false;
    r.j.run(ended("t1"));
    expect((await r.j.list()).map((x) => x.turn)).toEqual(["t1"]);
  });

  test("what an earlier version stored is read; what is no record is left out", async () => {
    const kv = memoryKv();
    await kv.put("index", ["old", 3, "bad", "gone"]);
    await kv.put("turn/old", {
      turn: "old",
      reason: "person",
      focus: [],
      attempt: 1,
      startedAt: "2026-12-25T10:00:00.000Z",
      steps: [],
    });
    await kv.put("turn/bad", "text");
    await kv.put("screens", { not: "a list" });
    const r = rig({}, kv);
    expect((await r.j.list()).map((x) => x.turn)).toEqual(["old"]);
    expect(await r.j.get("bad")).toBeNull();
    expect(await r.j.screens()).toEqual([]);
    r.j.run({ kind: "screened", results: [] });
    expect(await r.j.screens()).toHaveLength(1);
  });

  test("a store that cannot update is refused", () => {
    const { update: _, ...lacks } = memoryKv();
    expect(() => createJournal(lacks as unknown as KeyValue)).toThrow(
      "`update`",
    );
  });
});

describe("what a turn was given, posted, waited and cost", () => {
  const read = (from: number, to: number) => [{ stream: "s1", from, to }];
  const end = (over: object, next: unknown = null) =>
    ({
      kind: "turn_ended",
      end: {
        turn: turn("t1"),
        outcome: "completed",
        ms: 5,
        posts: [],
        ...over,
      },
      next,
    }) as unknown as RunEvent;

  test("from its start and steers to its end; a resend adds to it", async () => {
    const r = rig();
    r.j.run(started("t1", { read: read(1, 2) }));
    expect(await r.j.get("t1")).toMatchObject({ read: read(1, 2) });
    expect(await r.j.get("t1")).not.toHaveProperty("posted");
    r.j.run({
      kind: "notice",
      turn: turn("t1", { read: read(1, 3) }),
      streams: ["s1"],
      steered: true,
      read: read(3, 3),
    });
    expect((await r.j.get("t1"))?.read).toEqual(read(1, 3));
    r.j.run(
      end(
        {
          turn: turn("t1", { read: read(1, 3) }),
          posts: [{ stream: "s1", seq: 4 }],
          usage: { input: 10, output: 1, cost: 0.5 },
        },
        { resend: true, delayMs: 1 },
      ),
    );
    r.j.run(started("t1", { attempt: 2, read: read(1, 3) }));
    r.j.run(
      end({
        turn: turn("t1", { read: read(1, 3) }),
        posts: [{ stream: "s2", seq: 9 }],
        firstOutputMs: 40,
        usage: { input: 10, output: 1, cost: 0.25 },
      }),
    );
    expect(await r.j.get("t1")).toMatchObject({
      attempt: 2,
      read: read(1, 3),
      posted: [
        { stream: "s1", seq: 4 },
        { stream: "s2", seq: 9 },
      ],
      firstOutputMs: 40,
      usage: { input: 20, output: 2, cost: 0.75 },
    });
  });

  test("a steer the model never got is not what the turn was given, told during it or after it", async () => {
    const kv = memoryKv();
    const r = rig({}, kv);
    const dropped = (left?: ReturnType<typeof read>): RunEvent => ({
      kind: "steer_dropped",
      turn: turn("t1", left ? { read: left } : {}),
      read: read(3, 3),
    });
    r.j.run(started("t1", { read: read(1, 3) }));
    r.j.run(dropped(read(1, 2)));
    expect((await r.j.get("t1"))?.read).toEqual(read(1, 2));
    r.j.run(end({ turn: turn("t1", { read: read(1, 2) }) }));
    r.j.run(dropped());
    await r.j.flush();
    expect(await createJournal(kv).get("t1")).not.toHaveProperty("read");
    // Of a turn no longer kept: nothing is made.
    r.j.run({ ...dropped(), turn: turn("gone") } as RunEvent);
    await r.j.flush();
    expect(await kv.get("turn/gone")).toBeUndefined();
  });
});

test("a turn that went wrong has its error's shape, and no record has a token in it", async () => {
  const kv = memoryKv();
  const r = rig({}, kv);
  const key = `sk-${"aB3".repeat(8)}`;
  const fail = (id: string, over: object) => {
    r.j.run(started(id, { note: `use ${key}` }));
    r.j.run({
      kind: "turn_ended",
      end: { turn: turn(id), outcome: "failed", ms: 1, posts: [], ...over },
      next: null,
    } as unknown as RunEvent);
  };
  fail("t1", { failure: "auth", reason: `HTTP 401 for ${key} after 12 ms` });
  fail("t2", { failure: "auth", reason: "HTTP 401 for sk-other after 9 ms" });
  fail("t3", { outcome: "stalled" });
  fail("t4", { outcome: "aborted" });
  const [t4, t3, , t1] = await r.j.list();
  expect(t1?.errorShape).toBe("auth: HTTP 401 for <secret> after <n> ms");
  expect(t1).toMatchObject({ why: "HTTP 401 for ••• after 12 ms" });
  expect(t3?.errorShape).toBe("stalled");
  expect(t4).not.toHaveProperty("errorShape");
  expect(JSON.stringify(await kv.get("turn/t1"))).not.toContain(key);
});
