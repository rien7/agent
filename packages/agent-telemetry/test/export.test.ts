import { describe, expect, test } from "bun:test";
import {
  createTelemetry,
  kvSink,
  memorySink,
  type OtlpDrop,
  type OtlpExportOptions,
  type OtlpReply,
  type OtlpRequest,
  otlpExport,
  type TelemetryEvent,
} from "../src/index.ts";

const memoryKv = () => {
  const data = new Map<string, unknown>();
  return {
    data,
    get: async (k: string) => structuredClone(data.get(k)),
    put: async (k: string, v: unknown) => {
      if (v === undefined) data.delete(k);
      else data.set(k, structuredClone(v));
    },
  };
};

const spansOf = (r: OtlpRequest) =>
  r.resourceSpans.flatMap((x) => x.scopeSpans.flatMap((y) => y.spans));

/** A collector: answers with `reply`, and keeps what it took. */
const collector = () => {
  const c = {
    reply: (_: OtlpRequest): OtlpReply => ({ status: 200 }),
    /** Names of each request, taken or not. */
    tried: [] as string[][],
    /** Names of the spans it took. */
    taken: [] as string[],
    send: async (r: OtlpRequest) => {
      const names = spansOf(r).map((s) => s.name);
      c.tried.push(names);
      const reply = c.reply(r);
      if (reply.status < 300) c.taken.push(...names);
      return reply;
    },
  };
  return c;
};

/** A process over `kv`: its store, recorder and export, sending on `flush` only. */
const start = (
  kv: ReturnType<typeof memoryKv>,
  send: OtlpExportOptions["send"],
  o: Partial<OtlpExportOptions> = {},
) => {
  const store = kvSink(kv);
  const out = otlpExport({ store, cursor: kv, send, intervalMs: 0, ...o });
  const t = createTelemetry({ sinks: [store, out] });
  const span = (name: string) => t.end(t.begin({ type: "x", name }));
  return { store, out, t, span };
};

const clock = () => {
  const c = {
    ms: Date.parse("2026-01-01T00:00:00.000Z"),
    now: () => new Date(c.ms),
  };
  return c;
};

const until = async (ok: () => boolean) => {
  for (let i = 0; i < 400 && !ok(); i++)
    await new Promise((r) => setTimeout(r, 5));
  expect(ok()).toBe(true);
};

describe("otlpExport", () => {
  test("a collector down, a restart, then up: everything arrives once, in order", async () => {
    const kv = memoryKv();
    const c = collector();
    c.reply = () => ({ status: 503 });
    const a = start(kv, c.send);
    a.span("a");
    const turn = a.t.begin({ type: "turn", name: "t", agent: "helper" });
    a.t.point({ type: "said", in: turn });
    await a.t.flush();
    expect(c.taken).toEqual([]);
    expect(c.tried.length).toBe(1);
    await a.out.close();

    c.reply = () => ({ status: 200 });
    const b = start(kv, c.send);
    b.span("b");
    await b.t.flush();
    expect(c.taken).toEqual(["x a", "x b"]);

    // A span an earlier process began goes when it ends, with its points.
    let request: OtlpRequest | undefined;
    c.reply = (r) => {
      request = r;
      return { status: 202 };
    };
    b.t.end(turn);
    await b.t.flush();
    expect(c.taken).toEqual(["x a", "x b", "invoke_agent helper"]);
    expect(request && spansOf(request)[0]?.events.map((e) => e.name)).toEqual([
      "said",
    ]);
  });

  test("nothing taken is sent again: not on a later flush, nor after a restart", async () => {
    const kv = memoryKv();
    const c = collector();
    const a = start(kv, c.send, { batch: 2 });
    const turn = a.t.begin({ type: "x", name: "root" });
    for (const name of ["a", "b", "c"])
      a.t.end(a.t.begin({ type: "x", name, parent: turn }));
    await a.t.flush();
    await a.t.flush();
    expect(c.tried).toEqual([["x a", "x b"], ["x c"]]);
    await a.out.close();

    const b = start(kv, c.send);
    await b.t.flush();
    expect(c.tried.length).toBe(2);
    b.t.end(turn);
    // A point after its span was sent is its child.
    b.t.point({ type: "late", in: turn });
    await b.t.flush();
    expect(c.taken).toEqual(["x a", "x b", "x c", "x root", "late"]);
  });

  test("what was sent before a failure is not sent again after it", async () => {
    const kv = memoryKv();
    const c = collector();
    c.reply = () => ({ status: c.tried.length === 2 ? 500 : 200 });
    const time = clock();
    const a = start(kv, c.send, { batch: 1, now: time.now });
    for (const n of ["a", "b", "c"]) a.span(n);
    await a.t.flush();
    expect(c.tried).toEqual([["x a"], ["x b"]]);
    time.ms += 1000;
    await a.t.flush();
    expect(c.taken).toEqual(["x a", "x b", "x c"]);
    expect(await a.out.state()).toEqual({
      dropped: { spans: 0 },
      failures: 0,
    });
  });

  test.each([400, 422])("a %d is skipped, counted and told", async (status) => {
    const kv = memoryKv();
    const c = collector();
    const drops: OtlpDrop[] = [];
    const time = clock();
    const errors: unknown[] = [];
    c.reply = () => ({ status });
    const o: Partial<OtlpExportOptions> = {
      now: time.now,
      onDrop: (d) => drops.push(d),
      onError: (e) => errors.push(e),
    };
    const a = start(kv, c.send, o);
    a.span("bad1");
    a.span("bad2");
    await a.t.flush();
    c.reply = () => ({ status: 200 });
    a.span("good");
    await a.t.flush();
    expect(c.tried).toEqual([["x bad1", "x bad2"], ["x good"]]);
    const last = { at: time.now().toISOString(), spans: 2, status };
    expect(drops).toEqual([last]);
    expect(errors).toEqual([]);
    // The record is the cursor's: a later process has it.
    const b = start(kv, c.send, o);
    await b.t.flush();
    expect(c.tried.length).toBe(2);
    expect(await b.out.state()).toEqual({
      dropped: { spans: 2, last },
      failures: 0,
    });
  });

  test("a 413 is sent again in halves: only a span too large by itself is dropped", async () => {
    const kv = memoryKv();
    const c = collector();
    c.reply = (r) => ({
      status: spansOf(r).some((s) => s.name === "x big") ? 413 : 200,
    });
    const a = start(kv, c.send);
    for (const n of ["a", "b", "c", "big", "d", "e", "f"]) a.span(n);
    await a.t.flush();
    expect(c.taken).toEqual(["x a", "x b", "x c", "x d", "x e", "x f"]);
    // Whole batches again once it is out.
    expect(c.tried.map((names) => names.length)).toEqual([7, 4, 2, 2, 1, 1, 3]);
    expect((await a.out.state()).dropped).toMatchObject({
      spans: 1,
      last: { spans: 1, status: 413 },
    });
  });

  test("a collector's smaller limit is found again at each look, and every drop is counted", async () => {
    const c = collector();
    let limit = 2;
    c.reply = (r) => ({ status: spansOf(r).length > limit ? 413 : 200 });
    const a = start(memoryKv(), c.send);
    for (const n of ["a", "b", "c", "d"]) a.span(n);
    await a.t.flush();
    limit = 4;
    for (const n of ["e", "f", "g", "h"]) a.span(n);
    await a.t.flush();
    expect(c.tried.map((names) => names.length)).toEqual([4, 2, 2, 4]);
    c.reply = () => ({ status: 400 });
    a.span("i");
    await a.t.flush();
    a.span("j");
    await a.t.flush();
    expect((await a.out.state()).dropped).toMatchObject({
      spans: 2,
      last: { spans: 1 },
    });
  });

  test("a trace with nothing new is not read again; what comes during a look goes with the flush after it", async () => {
    const kv = memoryKv();
    const c = collector();
    const store = kvSink(kv);
    const read: string[] = [];
    let during = () => {};
    const out = otlpExport({
      store: {
        traces: (q) => store.traces(q),
        events: (id) => {
          read.push(id);
          return store.events(id);
        },
      },
      cursor: kv,
      send: async (r) => {
        during();
        return c.send(r);
      },
      intervalMs: 0,
    });
    const t = createTelemetry({ sinks: [store, out] });
    t.point({ type: "a" });
    await t.flush();
    await t.flush();
    expect(read.length).toBe(1);
    let second: Promise<void> | undefined;
    during = () => {
      during = () => {};
      t.point({ type: "c" });
      second = t.flush();
    };
    t.point({ type: "b" });
    await t.flush();
    await second;
    expect(c.taken).toEqual(["a", "b", "c"]);
    expect(new Set(read).size).toBe(read.length);
  });

  test("a trace whose last events were lost is sent again rather than cut short", async () => {
    const kv = memoryKv();
    const c = collector();
    const a = start(kv, c.send);
    const root = a.t.begin({ type: "x", name: "root" });
    for (const type of ["p1", "p2"])
      a.t.end(a.t.begin({ type: "x", name: type, parent: root }));
    await a.t.flush();
    await a.out.close();
    // The store's last write did not survive; the cursor's did.
    const key = `trace/${root.trace}/0`;
    kv.data.set(key, (kv.data.get(key) as unknown[]).slice(0, 1));
    const b = start(kv, c.send);
    b.t.end(root);
    await b.t.flush();
    expect(c.taken).toEqual(["x p1", "x p2", "x root"]);
  });

  test("a failure backs off, longer each time, or as Retry-After asks, up to a limit", async () => {
    const c = collector();
    const time = clock();
    const waits: number[] = [];
    const a = start(memoryKv(), c.send, {
      now: time.now,
      retryMs: 1000,
      retryMaxMs: 60_000,
      onError: (_, next) => waits.push(Date.parse(next.retryAt) - time.ms),
    });
    a.span("a");
    const replies: OtlpReply[] = [
      { status: 401 },
      { status: 503 },
      { status: 429, retryAfter: "30" },
      { status: 503, retryAfter: new Date(time.ms + 50_000).toUTCString() },
      { status: 503, retryAfter: "soon" },
      { status: 503, retryAfter: 86_400 },
    ];
    for (const reply of replies) {
      c.reply = () => reply;
      const tried = c.tried.length;
      await a.t.flush();
      expect(c.tried.length).toBe(tried + 1);
      // Not before the wait is over.
      time.ms += (waits.at(-1) as number) - 1;
      await a.t.flush();
      expect(c.tried.length).toBe(tried + 1);
      time.ms += 1;
    }
    // 33 s had passed of the date's 50.
    expect(waits).toEqual([1000, 2000, 30_000, 17_000, 16_000, 60_000]);
    expect((await a.out.state()).failures).toBe(6);
    c.reply = () => ({ status: 200 });
    await a.t.flush();
    expect(c.taken).toEqual(["x a"]);
  });

  test("a throw and no answer in time are failures; the request is told to stop", async () => {
    const time = clock();
    const errors: string[] = [];
    let send: OtlpExportOptions["send"] = () => {
      throw new Error("unreachable");
    };
    const a = start(memoryKv(), (r, o) => send(r, o), {
      now: time.now,
      timeoutMs: 10,
      onError: (e) => {
        errors.push((e as Error).message);
        throw new Error("a reporter that fails changes nothing");
      },
    });
    a.span("a");
    await a.t.flush();
    let signal: AbortSignal | undefined;
    send = (_, o) => {
      signal = o.signal;
      return new Promise(() => undefined);
    };
    time.ms += 1000;
    await a.t.flush();
    expect(signal?.aborted).toBe(true);
    expect(errors).toEqual(["unreachable", "no answer in 10 ms"]);
    const c = collector();
    send = c.send;
    time.ms += 2000;
    await a.t.flush();
    expect(c.taken).toEqual(["x a"]);
  });

  test("a cursor that cannot be read or kept is a failure, not a new start", async () => {
    const kv = memoryKv();
    const cursor = { ...kv };
    const c = collector();
    const time = clock();
    const errors: unknown[] = [];
    const store = kvSink(kv);
    const out = otlpExport({
      store,
      cursor,
      send: c.send,
      intervalMs: 0,
      now: time.now,
      onError: (e) => errors.push(e),
    });
    const t = createTelemetry({ sinks: [store, out] });
    t.point({ type: "a" });
    cursor.get = async () => {
      throw new Error("no kv");
    };
    await t.flush();
    expect(c.tried).toEqual([]);
    cursor.get = kv.get;
    cursor.put = async () => {
      throw new Error("no kv");
    };
    time.ms += 1000;
    await t.flush();
    expect(c.taken).toEqual(["a"]);
    // Kept with the next look, before anything else is sent, and not sent twice.
    cursor.put = kv.put;
    time.ms += 2000;
    await t.flush();
    expect(errors.length).toBe(2);
    expect(c.taken).toEqual(["a"]);
    const b = start(kv, c.send);
    await b.t.flush();
    expect(c.taken).toEqual(["a"]);
  });

  test("traces the store let go of leave the cursor; one of the same id is sent from its start", async () => {
    const kv = memoryKv();
    const c = collector();
    const time = clock();
    const store = kvSink(kv, { keep: 2 });
    const out = otlpExport({ store, cursor: kv, send: c.send, intervalMs: 0 });
    const t = createTelemetry({ sinks: [store, out], now: time.now });
    const kept = () =>
      Object.keys((kv.data.get("otlp/default") as { traces: object }).traces);
    for (const type of ["p1", "p2"]) t.point({ type });
    const at = (trace: string, id: string): TelemetryEvent => ({
      kind: "point",
      trace,
      id,
      at: time.now().toISOString(),
      type: id,
      attrs: {},
    });
    const write = (e: TelemetryEvent) => store.write(e);
    write(at("one", "a"));
    write(at("one", "b"));
    await out.flush();
    expect(c.taken).toContain("a");
    // Two others push it out, and it comes back, as long as before, between two looks.
    time.ms += 5000;
    write(at("two", "c"));
    write(at("three", "d"));
    await store.flush();
    write(at("one", "e"));
    write(at("one", "f"));
    await out.flush();
    expect(c.taken.slice(-3)).toEqual(["d", "e", "f"]);
    expect(kept().sort()).toEqual(["one", "three"]);
  });

  test("an event no OTLP can be made of is dropped, not in the way", async () => {
    const c = collector();
    const a = start(memoryKv(), c.send);
    a.t.point({ type: "a" });
    a.t.point({ type: "b", at: "not a time" });
    a.t.point({ type: "c" });
    await a.t.flush();
    expect(c.taken).toEqual(["a", "c"]);
    const { dropped } = await a.out.state();
    expect(dropped.spans).toBe(1);
    expect(dropped.last?.status).toBeUndefined();
  });

  test("two exports with names of their own over one kv each send everything", async () => {
    const kv = memoryKv();
    const [c1, c2] = [collector(), collector()];
    const store = memorySink();
    const t = createTelemetry({
      sinks: [
        store,
        otlpExport({ store, cursor: kv, send: c1.send, intervalMs: 0 }),
        otlpExport({
          store,
          cursor: kv,
          send: c2.send,
          intervalMs: 0,
          name: "second",
        }),
      ],
    });
    t.point({ type: "a" });
    await t.flush();
    expect([c1.taken, c2.taken]).toEqual([["a"], ["a"]]);
    expect([...kv.data.keys()]).toEqual(["otlp/default", "otlp/second"]);
  });

  test("by its timers: what was left goes after a start, a failure is tried again, close ends it", async () => {
    const kv = memoryKv();
    const c = collector();
    const a = start(kv, c.send);
    a.span("left");
    await a.store.flush();

    c.reply = () => ({ status: c.tried.length < 3 ? 503 : 200 });
    const b = start(kv, c.send, { intervalMs: 5, retryMs: 5 });
    await until(() => c.taken.length === 1);
    expect(c.tried.length).toBe(3);
    b.span("new");
    await until(() => c.taken.length === 2);
    expect(c.taken).toEqual(["x left", "x new"]);
    // An event does not bring the next try nearer.
    const before = c.tried.length;
    c.reply = () => {
      if (c.tried.length === before + 1) b.span("during");
      return { status: 503, retryAfter: 1 };
    };
    b.span("after");
    await until(() => c.tried.length > before);
    b.span("more");
    await new Promise((r) => setTimeout(r, 30));
    expect(c.tried.length).toBe(before + 1);
    c.reply = () => ({ status: 200 });
    await b.out.close();
    const tried = c.tried.length;
    b.span("later");
    await b.out.flush();
    await new Promise((r) => setTimeout(r, 20));
    expect(c.tried.length).toBe(tried);
  });
});
