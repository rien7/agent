/**
 * Sinks: where events go.
 * - `kvSink(kv)` / `memorySink()`: the newest traces in a key-value store,
 *   readable again (`TraceStore`: `traces`, `events`, `tree`);
 * - `jsonlSink({ write })`: one JSON line per event, through the host's
 *   writer (`fileSink` in `/fs` appends to a file);
 * - `otlpSink({ send })`: ended spans as OTLP/JSON requests, through the
 *   host's transport.
 * And `kvBlobs(kv)`, blobs in a key-value store.
 */

import {
  type OtlpRequest,
  type OtlpSpan,
  otlpPoint,
  otlpRequest,
  otlpSpan,
} from "./core/otlp.ts";
import { type Tree, tree } from "./core/tree.ts";
import type {
  PointEvent,
  SpanBegin,
  SpanStatus,
  TelemetryEvent,
} from "./core/types.ts";
import { telemetryDefaults } from "./defaults.ts";
import type { BlobStore, TelemetrySink } from "./recorder.ts";

/** A JSON key-value store (the kit's `KeyValue` is one); `put(k, undefined)` removes. */
export interface KeyValue {
  get(key: string): Promise<unknown>;
  put(key: string, value: unknown): Promise<void>;
}

export interface TraceSummary {
  trace: string;
  /** The first event's agent. */
  agent?: string;
  /** Its first span's type and name, or its point's type. */
  type: string;
  name: string;
  at: string;
  /** When its first span ended. */
  end?: string;
  status?: SpanStatus;
  events: number;
  /** Events past `maxEvents`, not kept. */
  dropped?: number;
}

/** A sink whose traces can be read again. */
export interface TraceStore extends TelemetrySink {
  /** Newest first. */
  traces(q?: { limit?: number; agent?: string }): Promise<TraceSummary[]>;
  events(trace: string): Promise<TelemetryEvent[]>;
  tree(trace: string): Promise<Tree>;
  flush(): Promise<void>;
}

export interface KvSinkOptions {
  /** Default: telemetryDefaults.kv.keep. */
  keep?: number;
  /** Default: telemetryDefaults.kv.maxEvents. */
  maxEvents?: number;
}

interface Stored {
  summary: TraceSummary;
  events: TelemetryEvent[];
}

const summaryOf = (e: TelemetryEvent): TraceSummary => ({
  trace: e.trace,
  ...(e.agent ? { agent: e.agent } : {}),
  type: e.kind === "begin" || e.kind === "point" ? e.type : "",
  name: e.kind === "begin" ? e.name : e.kind === "point" ? e.type : "",
  at: e.at,
  events: 0,
});

/** The newest `keep` traces in `kv`: `index` (oldest first) and `trace/<id>`. */
export function kvSink(kv: KeyValue, o: KvSinkOptions = {}): TraceStore {
  const keep = o.keep ?? telemetryDefaults.kv.keep;
  const maxEvents = o.maxEvents ?? telemetryDefaults.kv.maxEvents;
  /** Recent traces, with the id of their first span. */
  const live = new Map<string, Stored & { root?: string }>();
  let index: string[] | null = null;
  const queue: TelemetryEvent[] = [];
  let running: Promise<void> | null = null;
  const ids = async () => {
    index ??= ((await kv.get("index")) as string[] | undefined) ?? [];
    return index;
  };
  const traceOf = async (e: TelemetryEvent) => {
    const had = live.get(e.trace);
    if (had) return had;
    // A trace an earlier process began goes on where it was.
    const stored = (await ids()).includes(e.trace)
      ? ((await kv.get(`trace/${e.trace}`)) as Stored | undefined)
      : undefined;
    const first = stored?.events.find((x) => x.kind === "begin") as
      | SpanBegin
      | undefined;
    const s = stored
      ? { ...stored, ...(first ? { root: first.span } : {}) }
      : { summary: summaryOf(e), events: [] };
    live.set(e.trace, s);
    return s;
  };
  const add = (s: Stored & { root?: string }, e: TelemetryEvent) => {
    if (s.events.length >= maxEvents) {
      s.summary.dropped = (s.summary.dropped ?? 0) + 1;
      return;
    }
    s.events.push(e);
    s.summary.events = s.events.length;
    if (e.kind === "begin" && s.root === undefined) {
      s.root = e.span;
      s.summary = { ...s.summary, type: e.type, name: e.name };
      if (e.agent && !s.summary.agent) s.summary.agent = e.agent;
    }
    if (e.kind === "end" && e.span === s.root) {
      s.summary.end = e.at;
      s.summary.status = e.status;
    }
  };
  const run = async () => {
    while (queue.length > 0) {
      const batch = queue.splice(0);
      const touched = new Set<string>();
      for (const e of batch) {
        add(await traceOf(e), e);
        touched.add(e.trace);
      }
      const list = await ids();
      for (const t of touched) {
        const s = live.get(t);
        if (!s) continue;
        await kv.put(`trace/${t}`, { summary: s.summary, events: s.events });
        if (!list.includes(t)) list.push(t);
      }
      for (const old of list.splice(0, Math.max(0, list.length - keep))) {
        live.delete(old);
        await kv.put(`trace/${old}`, undefined);
      }
      await kv.put("index", list);
      // Only recent traces stay in memory.
      while (live.size > keep) live.delete(live.keys().next().value as string);
    }
  };
  const store: TraceStore = {
    write(e) {
      queue.push(e);
      running ??= run()
        .catch(() => undefined)
        .finally(() => {
          running = null;
          if (queue.length > 0) store.write(queue.pop() as TelemetryEvent);
        });
    },
    async flush() {
      while (running) await running;
    },
    async traces(q = {}) {
      await store.flush();
      const out: TraceSummary[] = [];
      for (const id of [...(await ids())].reverse()) {
        const s =
          live.get(id) ?? ((await kv.get(`trace/${id}`)) as Stored | undefined);
        if (!s) continue;
        if (q.agent !== undefined && s.summary.agent !== q.agent) continue;
        out.push({ ...s.summary });
        if (out.length >= (q.limit ?? keep)) break;
      }
      return out;
    },
    async events(trace) {
      await store.flush();
      const s =
        live.get(trace) ??
        ((await kv.get(`trace/${trace}`)) as Stored | undefined);
      return [...(s?.events ?? [])];
    },
    async tree(trace) {
      return tree(await store.events(trace));
    },
  };
  return store;
}

/** A `kvSink` over memory. */
export function memorySink(o: KvSinkOptions = {}): TraceStore {
  const data = new Map<string, unknown>();
  return kvSink(
    {
      get: async (k) => structuredClone(data.get(k)),
      put: async (k, v) => {
        if (v === undefined) data.delete(k);
        else data.set(k, structuredClone(v));
      },
    },
    o,
  );
}

/** One JSON line per event, written in order through `write` (batched per tick). */
export function jsonlSink(o: {
  write(lines: string): Promise<void>;
}): TelemetrySink & { flush(): Promise<void> } {
  let buffer: string[] = [];
  let chain: Promise<void> = Promise.resolve();
  const drain = async () => {
    if (buffer.length === 0) return;
    const lines = buffer;
    buffer = [];
    await o.write(`${lines.join("\n")}\n`);
  };
  return {
    write(e) {
      buffer.push(JSON.stringify(e));
      if (buffer.length === 1) chain = chain.then(drain).catch(() => undefined);
    },
    async flush() {
      chain = chain.then(drain).catch(() => undefined);
      await chain;
    },
  };
}

export interface OtlpSinkOptions {
  /** Send one request (POST it to `<collector>/v1/traces` as JSON, say). */
  send(request: OtlpRequest): Promise<void>;
  /** Default: telemetryDefaults.otlp.service. */
  service?: string;
  /** Default: telemetryDefaults.otlp.batch. */
  batch?: number;
  /** Default: telemetryDefaults.otlp.openSpans. */
  openSpans?: number;
}

/**
 * Ended spans, with the points made inside them, as OTLP requests; a point
 * on its own goes as a span of no duration. A point that comes after its
 * span ended is not sent (other sinks still have it). Sent when `batch`
 * spans are ready and on `flush`.
 */
export function otlpSink(o: OtlpSinkOptions): TelemetrySink & {
  flush(): Promise<void>;
} {
  const service = o.service ?? telemetryDefaults.otlp.service;
  const batch = o.batch ?? telemetryDefaults.otlp.batch;
  const max = o.openSpans ?? telemetryDefaults.otlp.openSpans;
  const open = new Map<string, { begin: SpanBegin; points: PointEvent[] }>();
  let ready: OtlpSpan[] = [];
  let chain: Promise<void> = Promise.resolve();
  const send = () => {
    if (ready.length === 0) return;
    const spans = ready;
    ready = [];
    chain = chain
      .then(() => o.send(otlpRequest(spans, { service })))
      .catch(() => undefined);
  };
  return {
    write(e) {
      if (e.kind === "begin") {
        open.set(e.span, { begin: e, points: [] });
        if (open.size > max) open.delete(open.keys().next().value as string);
        return;
      }
      if (e.kind === "point") {
        const s = e.span ? open.get(e.span) : undefined;
        if (s) s.points.push(e);
        else if (!e.span) ready.push(otlpPoint(e));
      } else {
        const s = open.get(e.span);
        if (!s) return;
        open.delete(e.span);
        const b = s.begin;
        ready.push(
          otlpSpan({
            trace: b.trace,
            span: b.span,
            ...(b.parent ? { parent: b.parent } : {}),
            type: b.type,
            name: b.name,
            ...(b.agent ? { agent: b.agent } : {}),
            start: b.at,
            end: e.at,
            status: e.status,
            ...(e.error === undefined ? {} : { error: e.error }),
            ...(b.links ? { links: b.links } : {}),
            attrs: { ...b.attrs, ...e.attrs },
            points: s.points,
            children: [],
          }),
        );
      }
      if (ready.length >= batch) send();
    },
    async flush() {
      send();
      await chain;
    },
  };
}

/** Blobs in a key-value store, under `blob/<id>`. */
export function kvBlobs(kv: KeyValue): BlobStore {
  return {
    put: async (id, text) => {
      if ((await kv.get(`blob/${id}`)) === undefined)
        await kv.put(`blob/${id}`, text);
    },
    get: async (id) => {
      const v = await kv.get(`blob/${id}`);
      return typeof v === "string" ? v : null;
    },
  };
}
