/**
 * The trace store contract, framework-free: `traceStoreContract(test, make)`
 * runs the checks every readable sink must pass (`kvSink`, `memorySink`, a
 * host's own). `make(options)` returns a fresh store; `reopen()`, when
 * given, a second store over the same storage (another process).
 */

import type { TelemetryEvent } from "./core/types.ts";
import type { TraceStore } from "./sinks.ts";

type Test = (name: string, fn: () => Promise<void>) => void;

const at = (s: number) => new Date(Date.UTC(2026, 0, 1, 0, 0, s)).toISOString();

const span = (
  trace: string,
  id: string,
  s: number,
  o: { parent?: string; type?: string; agent?: string } = {},
): TelemetryEvent => ({
  kind: "begin",
  trace,
  span: id,
  ...(o.parent ? { parent: o.parent } : {}),
  at: at(s),
  ...(o.agent ? { agent: o.agent } : {}),
  type: o.type ?? "turn",
  name: id,
  attrs: { n: s },
});

const end = (trace: string, id: string, s: number): TelemetryEvent => ({
  kind: "end",
  trace,
  span: id,
  at: at(s),
  status: "ok",
  attrs: { done: true },
});

export function traceStoreContract(
  test: Test,
  make: (o: { keep: number; maxEvents: number }) => {
    store: TraceStore;
    reopen?: () => TraceStore;
  },
) {
  const eq = (a: unknown, b: unknown, what: string) => {
    if (JSON.stringify(a) !== JSON.stringify(b))
      throw new Error(`${what}: ${JSON.stringify(a)} != ${JSON.stringify(b)}`);
  };

  test("trace store: events come back in order, with a tree and a summary", async () => {
    const { store } = make({ keep: 10, maxEvents: 100 });
    const events = [
      span("t1", "a", 1, { agent: "x" }),
      span("t1", "b", 2, { parent: "a", type: "tool" }),
      end("t1", "b", 3),
      end("t1", "a", 4),
    ];
    for (const e of events) store.write(e);
    eq(await store.events("t1"), events, "events");
    const t = await store.tree("t1");
    eq(t.roots.length, 1, "roots");
    eq(t.roots[0]?.children[0]?.span, "b", "child");
    eq(t.roots[0]?.attrs, { n: 1, done: true }, "attrs");
    const [summary] = await store.traces();
    eq(
      summary,
      {
        trace: "t1",
        agent: "x",
        type: "turn",
        name: "a",
        at: at(1),
        events: 4,
        end: at(4),
        status: "ok",
      },
      "summary",
    );
  });

  test("trace store: the newest traces are kept, newest first, by agent", async () => {
    const { store } = make({ keep: 2, maxEvents: 100 });
    store.write(span("t1", "a", 1, { agent: "x" }));
    store.write(span("t2", "b", 2, { agent: "y" }));
    store.write(span("t3", "c", 3, { agent: "x" }));
    eq(
      (await store.traces()).map((s) => s.trace),
      ["t3", "t2"],
      "kept",
    );
    eq(await store.events("t1"), [], "gone");
    eq(
      (await store.traces({ agent: "x" })).map((s) => s.trace),
      ["t3"],
      "by agent",
    );
    eq((await store.traces({ limit: 1 })).length, 1, "limit");
  });

  test("trace store: events past maxEvents are counted, not kept", async () => {
    const { store } = make({ keep: 5, maxEvents: 2 });
    store.write(span("t1", "a", 1));
    store.write(span("t1", "b", 2, { parent: "a" }));
    store.write(end("t1", "b", 3));
    store.write(end("t1", "a", 4));
    eq((await store.events("t1")).length, 2, "kept");
    eq((await store.traces())[0]?.dropped, 2, "dropped");
  });

  test("trace store: another store over the same storage reads and continues a trace", async () => {
    const made = make({ keep: 5, maxEvents: 100 });
    if (!made.reopen) return;
    made.store.write(span("t1", "a", 1));
    await made.store.flush();
    const again = made.reopen();
    eq((await again.events("t1")).length, 1, "read");
    again.write(end("t1", "a", 2));
    eq((await again.events("t1")).length, 2, "continued");
    eq((await again.traces())[0]?.status, "ok", "summary carried");
  });
}
