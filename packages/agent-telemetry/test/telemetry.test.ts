import { describe, expect, test } from "bun:test";
import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { dirBlobs, fileSink } from "../src/fs.ts";
import {
  blobId,
  createTelemetry,
  jsonlSink,
  kvBlobs,
  kvSink,
  memorySink,
  noTelemetry,
  type OtlpRequest,
  otlpSink,
  type TelemetryEvent,
  type TelemetryOptions,
  tree,
} from "../src/index.ts";
import { traceStoreContract } from "../src/testkit.ts";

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

const fixed = () => {
  let n = 0;
  let t = Date.parse("2026-01-01T00:00:00.000Z");
  return {
    now: () => {
      t += 1000;
      return new Date(t);
    },
    ids: {
      trace: () => (++n).toString(16).padStart(32, "0"),
      span: () => (++n).toString(16).padStart(16, "0"),
    },
  };
};

const collect = () => {
  const events: TelemetryEvent[] = [];
  return { events, sink: { write: (e: TelemetryEvent) => events.push(e) } };
};

describe("recorder", () => {
  test("spans nest by parent, points sit in a span or alone, ids and times are stamped", () => {
    const { events, sink } = collect();
    const t = createTelemetry({ sinks: [sink], ...fixed() });
    const turn = t.begin({
      type: "turn",
      name: "t1",
      agent: "a",
      attrs: { x: 1 },
    });
    const tool = t.begin({ type: "tool", name: "read", parent: turn });
    t.point({ type: "note", in: tool, attrs: { k: "v" } });
    t.end(tool, {
      status: "error",
      error: "boom",
      attrs: { outcome: "internal" },
    });
    t.end(turn);
    t.point({ type: "alone" });
    expect(tool.trace).toBe(turn.trace);
    expect(events.map((e) => e.kind)).toEqual([
      "begin",
      "begin",
      "point",
      "end",
      "end",
      "point",
    ]);
    expect(events[1]).toMatchObject({ parent: turn.span, trace: turn.trace });
    expect(events[2]).toMatchObject({ span: tool.span, attrs: { k: "v" } });
    expect(events[3]).toMatchObject({ status: "error", error: "boom" });
    expect(events[4]).toMatchObject({ status: "ok" });
    const alone = events[5];
    expect(alone).not.toHaveProperty("span");
    expect(alone?.trace).not.toBe(turn.trace);
    expect(events[0]?.at).toBe("2026-01-01T00:00:01.000Z");
  });

  test("default ids are hex of OTLP's sizes", () => {
    const { events, sink } = collect();
    const t = createTelemetry({ sinks: [sink] });
    t.end(t.begin({ type: "x", name: "y" }));
    const b = events[0];
    if (b?.kind !== "begin") throw new Error("no begin");
    expect(b.trace).toMatch(/^[0-9a-f]{32}$/);
    expect(b.span).toMatch(/^[0-9a-f]{16}$/);
  });

  test("blobs only at full with a store; the same text is one blob", async () => {
    const kv = memoryKv();
    const blobs = kvBlobs(kv);
    const full = createTelemetry({ sinks: [], content: "full", blobs });
    const a = full.blob("hello");
    const b = full.blob("hello");
    expect(a).toEqual({ blob: blobId("hello"), chars: 5 });
    expect(b).toEqual(a);
    await full.flush();
    expect(await blobs.get(a?.blob as string)).toBe("hello");
    expect([...kv.data.keys()]).toEqual([`blob/${a?.blob}`]);
    expect(
      createTelemetry({ sinks: [], content: "full" }).blob("x"),
    ).toBeUndefined();
    expect(
      createTelemetry({ sinks: [], content: "masked", blobs }).blob("x"),
    ).toBeUndefined();
    expect(createTelemetry({ sinks: [] }).content).toBe("none");
  });

  test("a throwing sink or a failing blob store changes nothing", async () => {
    const { events, sink } = collect();
    const t = createTelemetry({
      sinks: [
        {
          write: () => {
            throw new Error("down");
          },
          flush: async () => {
            throw new Error("down");
          },
        },
        sink,
      ],
      content: "full",
      blobs: {
        put: async () => {
          throw new Error("disk full");
        },
        get: async () => null,
      },
    });
    t.point({ type: "p" });
    expect(t.blob("x")).toMatchObject({ chars: 1 });
    await t.flush();
    expect(events.length).toBe(1);
  });

  test("noTelemetry records nothing", async () => {
    const r = noTelemetry.begin({ type: "x", name: "y" });
    noTelemetry.end(r);
    noTelemetry.point({ type: "p" });
    expect(noTelemetry.blob("x")).toBeUndefined();
    await noTelemetry.flush();
    expect(noTelemetry.content).toBe("none");
  });
});

describe("tree", () => {
  test("children under parents, points under spans, unknown parents are roots", () => {
    const { events, sink } = collect();
    const t = createTelemetry({ sinks: [sink], ...fixed() });
    const a = t.begin({ type: "turn", name: "a" });
    const b = t.begin({ type: "tool", name: "b", parent: a });
    t.point({ type: "p", in: b });
    t.end(b, { attrs: { ok: true } });
    const orphan = { trace: a.trace, span: "ffffffffffffffff" };
    t.begin({ type: "tool", name: "c", parent: orphan });
    t.point({ type: "lost", in: orphan });
    const r = tree(events);
    expect(r.roots.map((n) => n.name)).toEqual(["a", "c"]);
    expect(r.roots[0]?.children[0]).toMatchObject({
      name: "b",
      status: "ok",
      attrs: { ok: true },
    });
    expect(r.roots[0]?.end).toBeUndefined();
    expect(r.roots[0]?.children[0]?.points.map((p) => p.type)).toEqual(["p"]);
    expect(r.points.map((p) => p.type)).toEqual(["lost"]);
  });
});

traceStoreContract(test, (o) => {
  const kv = memoryKv();
  return { store: kvSink(kv, o), reopen: () => kvSink(kv, o) };
});
traceStoreContract(test, (o) => ({ store: memorySink(o) }));
traceStoreContract(test, (o) => {
  const kv = memoryKv();
  return {
    store: kvSink(kv, { ...o, segment: 3 }),
    reopen: () => kvSink(kv, { ...o, segment: 7 }),
  };
});

describe("kv sink", () => {
  const counted = () => {
    const kv = memoryKv();
    const w = { puts: 0, chars: 0, byKey: new Map<string, number>() };
    return {
      kv,
      w,
      store: {
        get: kv.get,
        put: async (k: string, v: unknown) => {
          w.puts++;
          w.chars += JSON.stringify(v ?? null).length;
          w.byKey.set(k, (w.byKey.get(k) ?? 0) + 1);
          await kv.put(k, v);
        },
      },
    };
  };

  test("a write stores what it changed: a long trace costs what it adds", async () => {
    const { store, w, kv } = counted();
    const sink = kvSink(store, { segment: 50 });
    const t = createTelemetry({ sinks: [sink], ...fixed() });
    const turn = t.begin({ type: "turn", name: "t" });
    for (let i = 0; i < 250; i++) {
      t.end(t.begin({ type: "tool", name: "x", parent: turn }));
      await new Promise((r) => setTimeout(r, 0));
    }
    t.end(turn);
    await t.flush();
    const held = [...kv.data.entries()]
      .filter(([k]) => k.startsWith("trace/"))
      .reduce((n, [, v]) => n + JSON.stringify(v).length, 0);
    // Each tick writes the head and one segment of at most 50 events, not the whole trace.
    expect(w.chars / held).toBeLessThan(40);
    expect(w.byKey.get("index")).toBe(1);
    expect(kv.data.get("index")).toEqual([turn.trace]);
    expect((await sink.events(turn.trace)).length).toBe(502);
  });

  test("the index is written only when the traces kept change; a trace let go takes its segments", async () => {
    const { store, w, kv } = counted();
    const sink = kvSink(store, { keep: 1, segment: 2 });
    for (let i = 0; i < 5; i++)
      sink.write({
        kind: "point",
        trace: "t1",
        id: `p${i}`,
        at: "2026-01-01T00:00:00.000Z",
        type: "p",
        attrs: {},
      });
    await sink.flush();
    expect(w.byKey.get("index")).toBe(1);
    const before = w.puts;
    sink.write({
      kind: "point",
      trace: "t1",
      id: "p5",
      at: "2026-01-01T00:00:00.000Z",
      type: "p",
      attrs: {},
    });
    await sink.flush();
    expect(w.puts - before).toBe(2); // its segment and its head
    expect(w.byKey.get("index")).toBe(1);
    sink.write({
      kind: "point",
      trace: "t2",
      id: "q",
      at: "2026-01-01T00:00:00.000Z",
      type: "q",
      attrs: {},
    });
    await sink.flush();
    expect(w.byKey.get("index")).toBe(2);
    expect([...kv.data.keys()].sort()).toEqual([
      "index",
      "trace/t2",
      "trace/t2/0",
    ]);
  });

  test("a trace an earlier version kept as one list is read and continued", async () => {
    const kv = memoryKv();
    const begin: TelemetryEvent = {
      kind: "begin",
      trace: "t1",
      span: "a",
      at: "2026-01-01T00:00:00.000Z",
      type: "turn",
      name: "a",
      attrs: {},
    };
    await kv.put("index", ["t1"]);
    await kv.put("trace/t1", {
      summary: {
        trace: "t1",
        type: "turn",
        name: "a",
        at: begin.at,
        events: 1,
      },
      events: [begin],
    });
    const sink = kvSink(kv, { segment: 10 });
    expect(await sink.events("t1")).toEqual([begin]);
    sink.write({
      kind: "end",
      trace: "t1",
      span: "a",
      at: "2026-01-01T00:00:01.000Z",
      status: "ok",
      attrs: {},
    });
    expect((await sink.events("t1")).map((e) => e.kind)).toEqual([
      "begin",
      "end",
    ]);
    expect((await sink.traces())[0]).toMatchObject({ status: "ok", events: 2 });
    expect(kvSink(kv).events("t1")).resolves.toHaveLength(2);
  });
});

describe("jsonl", () => {
  test("one line per event, in order, batched", async () => {
    const writes: string[] = [];
    const s = jsonlSink({ write: async (l) => void writes.push(l) });
    const t = createTelemetry({ sinks: [s], ...fixed() });
    t.point({ type: "a" });
    t.point({ type: "b" });
    await t.flush();
    t.point({ type: "c" });
    await t.flush();
    expect(writes.length).toBe(2);
    const lines = writes.join("").trim().split("\n");
    expect(lines.map((l) => JSON.parse(l).type)).toEqual(["a", "b", "c"]);
  });

  test("files: events appended, blobs written once", async () => {
    const dir = await mkdtemp(join(tmpdir(), "telemetry-"));
    const path = join(dir, "sub", "events.jsonl");
    const blobs = dirBlobs(join(dir, "blobs"));
    const t = createTelemetry({
      sinks: [fileSink(path)],
      content: "full",
      blobs,
      ...fixed(),
    });
    t.point({ type: "a", attrs: { text: t.blob("long text") ?? null } });
    t.blob("long text");
    await t.flush();
    const line = JSON.parse((await readFile(path, "utf8")).trim());
    expect(line.attrs.text.chars).toBe(9);
    expect(await blobs.get(line.attrs.text.blob)).toBe("long text");
    expect(await blobs.get("missing")).toBeNull();
  });
});

describe("otlp", () => {
  const run = async (batch = 100) => {
    const sent: OtlpRequest[] = [];
    const s = otlpSink({
      send: async (r) => void sent.push(r),
      batch,
      service: "svc",
    });
    const t = createTelemetry({ sinks: [s], ...fixed() });
    return { sent, t, s };
  };

  test("turn, model and tool spans carry the GenAI names; points become span events", async () => {
    const { sent, t } = await run();
    const turn = t.begin({
      type: "turn",
      name: "turn-1",
      agent: "helper",
      attrs: { conversation: "c1", reason: "person" },
    });
    const model = t.begin({
      type: "model",
      name: "m-large",
      agent: "helper",
      parent: turn,
      attrs: { provider: "p" },
    });
    t.end(model, {
      attrs: { stop: "stop", "tokens.input": 10, "tokens.output": 2 },
    });
    const tool = t.begin({
      type: "tool",
      name: "notes_read",
      parent: turn,
      attrs: { call: "c-9" },
    });
    t.point({ type: "tool.output", in: tool, attrs: { chars: 4 } });
    t.end(tool, {
      status: "error",
      error: "no such note",
      attrs: { outcome: "not_found" },
    });
    t.end(turn, {
      attrs: { "tokens.input": 10, list: ["a", "b"], obj: { a: 1 }, f: 0.5 },
    });
    t.point({ type: "mcp.connected", attrs: { server: "s" } });
    await t.flush();
    const spans = sent.flatMap(
      (r) => r.resourceSpans[0]?.scopeSpans[0]?.spans ?? [],
    );
    expect(sent[0]?.resourceSpans[0]?.resource.attributes).toEqual([
      { key: "service.name", value: { stringValue: "svc" } },
    ]);
    const byName = Object.fromEntries(spans.map((s) => [s.name, s]));
    const attr = (name: string, key: string) =>
      byName[name]?.attributes.find((a) => a.key === key)?.value;
    expect(Object.keys(byName)).toEqual([
      "chat m-large",
      "execute_tool notes_read",
      "invoke_agent helper",
      "mcp.connected",
    ]);
    expect(byName["chat m-large"]?.kind).toBe(3);
    expect(byName["chat m-large"]?.parentSpanId).toBe(turn.span);
    expect(attr("chat m-large", "gen_ai.request.model")).toEqual({
      stringValue: "m-large",
    });
    expect(attr("chat m-large", "gen_ai.usage.input_tokens")).toEqual({
      intValue: "10",
    });
    expect(attr("chat m-large", "gen_ai.response.finish_reasons")).toEqual({
      arrayValue: { values: [{ stringValue: "stop" }] },
    });
    expect(attr("invoke_agent helper", "gen_ai.conversation.id")).toEqual({
      stringValue: "c1",
    });
    expect(attr("invoke_agent helper", "agent.list")).toEqual({
      arrayValue: { values: [{ stringValue: "a" }, { stringValue: "b" }] },
    });
    expect(attr("invoke_agent helper", "agent.obj")).toEqual({
      stringValue: '{"a":1}',
    });
    expect(attr("invoke_agent helper", "agent.f")).toEqual({
      doubleValue: 0.5,
    });
    expect(attr("execute_tool notes_read", "gen_ai.tool.call.id")).toEqual({
      stringValue: "c-9",
    });
    expect(attr("execute_tool notes_read", "error.type")).toEqual({
      stringValue: "not_found",
    });
    expect(byName["execute_tool notes_read"]?.status).toEqual({
      code: 2,
      message: "no such note",
    });
    expect(byName["execute_tool notes_read"]?.events).toEqual([
      {
        timeUnixNano: expect.any(String),
        name: "tool.output",
        attributes: [{ key: "agent.chars", value: { intValue: "4" } }],
      },
    ]);
    const start = BigInt(
      byName["invoke_agent helper"]?.startTimeUnixNano ?? "0",
    );
    const stop = BigInt(byName["invoke_agent helper"]?.endTimeUnixNano ?? "0");
    expect(stop > start).toBe(true);
    expect(byName["mcp.connected"]?.startTimeUnixNano).toBe(
      byName["mcp.connected"]?.endTimeUnixNano,
    );
  });

  test("batches by size; a span never ended is not sent", async () => {
    const { sent, t } = await run(2);
    for (let i = 0; i < 3; i++) t.end(t.begin({ type: "x", name: `n${i}` }));
    t.begin({ type: "x", name: "open" });
    await new Promise((r) => setTimeout(r, 0));
    expect(sent.length).toBe(1);
    await t.flush();
    expect(sent.length).toBe(2);
    const names = sent.flatMap(
      (r) => r.resourceSpans[0]?.scopeSpans[0]?.spans.map((s) => s.name) ?? [],
    );
    expect(names).toEqual(["x n0", "x n1", "x n2"]);
  });

  test("a waiting batch goes after intervalMs; a failed send is reported", async () => {
    const sent: OtlpRequest[] = [];
    const errors: unknown[] = [];
    let fail = false;
    const s = otlpSink({
      send: async (r) => {
        if (fail) throw new Error("collector down");
        sent.push(r);
      },
      intervalMs: 5,
      onError: (e) => errors.push(e),
    });
    const t = createTelemetry({ sinks: [s], ...fixed() });
    t.end(t.begin({ type: "x", name: "a" }));
    expect(sent.length).toBe(0);
    await new Promise((r) => setTimeout(r, 30));
    expect(sent.length).toBe(1);
    fail = true;
    t.end(t.begin({ type: "x", name: "b" }));
    await t.flush();
    expect(errors.map((e) => (e as Error).message)).toEqual(["collector down"]);
  });

  test("a sub-agent span is invoke_agent with its kind and model", async () => {
    const { sent, t } = await run();
    const turn = t.begin({ type: "turn", name: "t", agent: "helper" });
    const sub = t.begin({
      type: "agent",
      name: "general-purpose",
      agent: "helper",
      parent: turn,
      attrs: { subagent: "call-1", model: "m-small" },
    });
    t.end(sub);
    t.end(turn);
    await t.flush();
    const spans = sent.flatMap(
      (r) => r.resourceSpans[0]?.scopeSpans[0]?.spans ?? [],
    );
    const s = spans.find((x) => x.name === "invoke_agent general-purpose");
    const attr = (key: string) =>
      s?.attributes.find((a) => a.key === key)?.value;
    expect(attr("gen_ai.operation.name")).toEqual({
      stringValue: "invoke_agent",
    });
    expect(attr("gen_ai.agent.name")).toEqual({
      stringValue: "general-purpose",
    });
    expect(attr("gen_ai.request.model")).toEqual({ stringValue: "m-small" });
    expect(s?.parentSpanId).toBe(turn.span);
  });

  test("a point after its span was sent goes as its child", async () => {
    const { sent, t } = await run();
    const span = t.begin({ type: "turn", name: "t" });
    t.end(span);
    t.point({ type: "context.synced", in: span, attrs: { upserted: 1 } });
    await t.flush();
    const spans = sent.flatMap(
      (r) => r.resourceSpans[0]?.scopeSpans[0]?.spans ?? [],
    );
    const late = spans.find((x) => x.name === "context.synced");
    expect(late?.parentSpanId).toBe(span.span);
    expect(late?.traceId).toBe(span.trace);
  });
});

describe("what is taken out of what is recorded", () => {
  const key = `sk-${"aB3".repeat(8)}`;
  const record = (o: Partial<TelemetryOptions> = {}) => {
    const got: TelemetryEvent[] = [];
    const kv = new Map<string, unknown>();
    const t = createTelemetry({
      sinks: [{ write: (e) => void got.push(e) }],
      content: "full",
      blobs: {
        put: async (id, text) => void kv.set(id, text),
        get: async () => null,
      },
      ...o,
    });
    const s = t.begin({
      type: "tool",
      name: `n ${key}`,
      attrs: { deep: [{ v: key }], text: t.blob(`says ${key}`) as never },
    });
    t.point({ type: "error", in: s, attrs: { error: `refused ${key}` } });
    t.end(s, { status: "error", error: `after 12 ms: ${key}` });
    return { got, kv, t };
  };

  test("no token gets to a sink or a blob, whoever recorded it", async () => {
    const { got, kv, t } = record();
    await t.flush();
    expect(got).toHaveLength(3);
    expect(JSON.stringify([got, [...kv]])).not.toContain(key);
    expect([...kv.values()]).toEqual(["says •••"]);
  });

  test("the host's own secrets go too; a scrub that throws leaves nothing", () => {
    const own = record({ scrub: (x) => x.replaceAll("refused", "***") });
    expect(JSON.stringify(own.got)).not.toContain("refused");
    expect(JSON.stringify(own.got)).not.toContain(key);
    const broken = record({
      scrub: () => {
        throw new Error("no");
      },
    });
    expect(broken.got[2]).toMatchObject({ kind: "end", error: "" });
  });

  test("an error has its shape; one given is kept", () => {
    const { got, t } = record();
    expect(got[1]?.kind !== "begin" && got[1]?.attrs["error.shape"]).toBe(
      "refused <secret>",
    );
    expect(got[2]?.attrs["error.shape"]).toBe("after <n> ms: <secret>");
    const s = t.begin({ type: "x", name: "x" });
    t.end(s, { status: "error", error: "a 1", attrs: { "error.shape": "a" } });
    expect(got.at(-1)?.attrs["error.shape"]).toBe("a");
    t.end(t.begin({ type: "x", name: "x" }));
    expect(got.at(-1)?.attrs).toEqual({});
  });
});

describe("spans nobody will end", () => {
  test("what an earlier process left open is abandoned; what runs here is not", async () => {
    const data = new Map<string, unknown>();
    const kv = {
      get: async (k: string) => structuredClone(data.get(k)),
      put: async (k: string, v: unknown) =>
        void (v === undefined ? data.delete(k) : data.set(k, v)),
    };
    const before = kvSink(kv);
    const t = createTelemetry({ sinks: [before] });
    const turn = t.begin({ type: "turn", name: "one" });
    t.end(t.begin({ type: "tool", name: "done", parent: turn }));
    t.begin({ type: "tool", name: "cut", parent: turn });
    t.point({ type: "alone" });
    const [, running] = await before.traces();
    expect(running).not.toHaveProperty("abandoned");
    expect((await before.tree(turn.trace)).roots[0]).not.toHaveProperty(
      "abandoned",
    );

    // Another process: it reads what is there, and goes on in the same trace.
    const after = kvSink(kv);
    const [point, dead] = await after.traces();
    expect(point).not.toHaveProperty("abandoned");
    expect(dead).toMatchObject({ trace: turn.trace, abandoned: true });
    createTelemetry({ sinks: [after] }).begin({
      type: "turn",
      name: "two",
      trace: turn.trace,
    });
    const { roots } = await after.tree(turn.trace);
    expect(roots.map((r) => [r.name, r.abandoned])).toEqual([
      ["one", true],
      ["two", undefined],
    ]);
    expect(roots[0]?.children.map((r) => [r.name, r.abandoned])).toEqual([
      ["done", undefined],
      ["cut", true],
    ]);
  });

  test("without knowing what runs, a tree calls nothing abandoned", () => {
    const { roots } = tree([
      {
        kind: "begin",
        trace: "t",
        span: "s",
        at: "2026-01-01T00:00:00.000Z",
        type: "turn",
        name: "x",
        attrs: {},
      },
    ]);
    expect(roots[0]).not.toHaveProperty("abandoned");
  });
});
