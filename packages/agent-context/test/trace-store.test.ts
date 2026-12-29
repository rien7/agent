/** When the trace is stored: what a turn's events cost, and what a crash takes. */
import { describe, expect, test } from "bun:test";
import type { Trace, TraceEvent } from "../src/core/index.ts";
import {
  type ContextOptions,
  type ContextStore,
  createContext,
  memoryContextStore,
  readTrace,
} from "../src/engine.ts";
import { scriptedHost } from "../src/testing.ts";

const settle = async () => {
  for (let i = 0; i < 5; i++) await new Promise((r) => setTimeout(r, 0));
};
/** Timers a test lets go by hand. */
function clock() {
  let at = 0;
  const due = new Set<{ at: number; fn: () => void }>();
  return {
    after: (ms: number, fn: () => void) => {
      const t = { at: at + ms, fn };
      due.add(t);
      return () => void due.delete(t);
    },
    async pass(ms: number) {
      at += ms;
      for (const t of [...due])
        if (t.at <= at) {
          due.delete(t);
          t.fn();
        }
      await settle();
    },
    waiting: () => due.size,
  };
}
const at = "2026-12-29T10:00:00.000Z";
const call = (id: string): TraceEvent[] => [
  { kind: "tool_started", at, callId: id, tool: "Read" },
  { kind: "tool_input", at, callId: id, input: `{"path":"${id}.ts"}` },
  { kind: "tool_ended", at, callId: id, failed: false },
];

async function setup(extra: Partial<ContextOptions> = {}) {
  const inner = memoryContextStore();
  const writes: Trace[] = [];
  const state = { fails: false };
  const store: ContextStore = {
    get: inner.get,
    async put(k, v) {
      if (k.endsWith("/trace")) {
        if (state.fails) throw new Error("disk full");
        writes.push(structuredClone(v) as Trace);
      }
      await inner.put(k, v);
    },
  };
  const time = clock();
  const engine = createContext({
    host: scriptedHost({ window: 128_000 }),
    sources: [],
    store,
    after: time.after,
    traceMs: 1_000,
    ...extra,
  });
  await engine.open("c");
  const tell = async (events: TraceEvent[]) => {
    for (const e of events) await engine.record("c", e);
  };
  return { engine, store, writes, time, tell, state };
}

describe("engine: storing the trace", () => {
  test("a turn's calls are stored together, and the end of the turn at once", async () => {
    const r = await setup();
    for (let i = 0; i < 20; i++) await r.tell(call(`${i}`));
    // Read here, it is up to date; in the store there is nothing yet.
    expect((await r.engine.trace("c"))?.actions).toHaveLength(20);
    expect(r.writes).toHaveLength(0);
    await r.tell([
      { kind: "text", at, text: "Done." },
      { kind: "turn_ended", at },
    ]);
    expect(r.writes).toHaveLength(1);
    const kept = await readTrace(r.store, "c");
    expect(kept?.actions).toHaveLength(20);
    expect(kept?.notes.map((n) => n.text)).toEqual(["Done."]);
    // Nothing is due after it.
    expect(r.time.waiting()).toBe(0);
    await r.time.pass(5_000);
    expect(r.writes).toHaveLength(1);
  });

  test("a crash takes no more than `traceMs` of it: more changes do not put the write off", async () => {
    const r = await setup();
    await r.tell(call("0"));
    for (let i = 1; i <= 9; i++) {
      await r.time.pass(100);
      await r.tell(call(`${i}`));
    }
    expect(r.writes).toHaveLength(0);
    await r.time.pass(100);
    expect(r.writes).toHaveLength(1);
    expect((await readTrace(r.store, "c"))?.actions).toHaveLength(10);
    // Text alone is stored with what comes next, as ever.
    await r.tell([{ kind: "text", at, text: "Hm" }]);
    expect(r.time.waiting()).toBe(0);
    await r.tell(call("10"));
    expect(r.time.waiting()).toBe(1);
  });

  test("`flush` stores what is due, an event on its way in too; again it has nothing to do", async () => {
    const r = await setup();
    await r.tell(call("0"));
    for (const e of call("1")) void r.engine.record("c", e);
    await r.engine.flush();
    expect((await readTrace(r.store, "c"))?.actions).toHaveLength(2);
    const n = r.writes.length;
    await r.engine.flush();
    expect(r.writes).toHaveLength(n);
    expect(r.time.waiting()).toBe(0);
  });

  test("a write that failed is made with the next change, or by `flush`, which says so", async () => {
    const r = await setup();
    r.state.fails = true;
    await r.tell(call("0"));
    await r.time.pass(1_000);
    await expect(r.engine.flush()).rejects.toThrow("disk full");
    r.state.fails = false;
    await r.tell(call("1"));
    await r.time.pass(1_000);
    expect((await readTrace(r.store, "c"))?.actions).toHaveLength(2);
  });

  test("with 0 every change is stored as it comes", async () => {
    const r = await setup({ traceMs: 0 });
    await r.tell(call("0"));
    expect(r.writes).toHaveLength(3);
    expect(r.time.waiting()).toBe(0);
  });

  test("the timer of its own stores it too", async () => {
    const store = memoryContextStore();
    const engine = createContext({
      host: scriptedHost({ window: 128_000 }),
      sources: [],
      store,
      traceMs: 5,
    });
    await engine.open("c");
    for (const e of call("0")) await engine.record("c", e);
    for (let i = 0; i < 200 && !(await readTrace(store, "c")); i++)
      await new Promise((r) => setTimeout(r, 5));
    expect((await readTrace(store, "c"))?.actions).toHaveLength(1);
  });
});
