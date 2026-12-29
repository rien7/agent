/**
 * Sinks: where events go.
 * - `kvSink(kv)` / `memorySink()`: the newest traces in a key-value store,
 *   readable again (`TraceStore`: `traces`, `events`, `tree`);
 * - `jsonlSink({ write })`: one JSON line per event, through the host's
 *   writer (`fileSink` in `/fs` appends to a file);
 * - `otlpSink({ send })`: ended spans as OTLP/JSON requests, through the
 *   host's transport, from memory (`otlpExport` in `export.ts` sends a
 *   store's events at least once).
 * And `kvBlobs(kv)`, blobs in a key-value store.
 */

import {
  type OtlpRequest,
  type OtlpSpan,
  otlpRequest,
  otlpSpans,
} from "./core/otlp.ts";
import { type Tree, tree } from "./core/tree.ts";
import type { SpanStatus, TelemetryEvent } from "./core/types.ts";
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
  /** Its first span has no end and will have none: the process that recorded it ended first. */
  abandoned?: true;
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
  /** With `abandoned` on the spans nobody will end. */
  tree(trace: string): Promise<Tree>;
  flush(): Promise<void>;
}

export interface KvSinkOptions {
  /** Default: telemetryDefaults.kv.keep. */
  keep?: number;
  /** Default: telemetryDefaults.kv.maxEvents. */
  maxEvents?: number;
  /** Default: telemetryDefaults.kv.segment. */
  segment?: number;
}

/** `trace/<id>`: the summary and how many segments `trace/<id>/<n>` hold its events. */
interface Head {
  summary: TraceSummary;
  segments: number;
  /** Its first span: a trace that is only a point has none. */
  root?: string;
}

/** A trace being written: its last segment and the ones not stored yet. */
interface Live {
  summary: TraceSummary;
  root?: string;
  segments: number;
  /** Segments in memory: the last one, and any changed and not yet stored. */
  held: Map<number, TelemetryEvent[]>;
  dirty: Set<number>;
  /** Spans begun and kept that have not ended: their ends are kept past `maxEvents`. */
  open: Set<string>;
  /** Those of them begun through this sink: whoever ends them is still there. */
  here: Set<string>;
}

const summaryOf = (e: TelemetryEvent): TraceSummary => ({
  trace: e.trace,
  ...(e.agent ? { agent: e.agent } : {}),
  type: e.kind === "begin" || e.kind === "point" ? e.type : "",
  name: e.kind === "begin" ? e.name : e.kind === "point" ? e.type : "",
  at: e.at,
  events: 0,
});

/**
 * The newest `keep` traces in `kv`: `index` (their ids, oldest first),
 * `trace/<id>` (a summary) and `trace/<id>/<n>` (its events, `segment` to a
 * key). A write stores only the segments it changed, so a long trace costs
 * what it adds, not what it holds. Past `maxEvents` new spans and points are
 * counted as dropped; the ends of spans already kept are still kept.
 *
 * A span without an end that was not begun through this sink is `abandoned`:
 * the process that began it is gone. So read traces through the sink the
 * recorder writes to: another one over the same kv takes what is still
 * running for abandoned.
 */
export function kvSink(kv: KeyValue, o: KvSinkOptions = {}): TraceStore {
  const keep = o.keep ?? telemetryDefaults.kv.keep;
  const maxEvents = o.maxEvents ?? telemetryDefaults.kv.maxEvents;
  const segment = Math.max(1, o.segment ?? telemetryDefaults.kv.segment);
  const live = new Map<string, Live>();
  const dirty = new Set<string>();
  let index: string[] | null = null;
  let indexDirty = false;
  const queue: TelemetryEvent[] = [];
  let running: Promise<void> | null = null;
  const headKey = (id: string) => `trace/${id}`;
  const segKey = (id: string, n: number) => `trace/${id}/${n}`;

  const ids = async () => {
    index ??= ((await kv.get("index")) as string[] | undefined) ?? [];
    return index;
  };
  /**
   * A trace as stored: its summary and segments, as written. An earlier
   * version kept one list (`legacy`): it is cut into segments when continued.
   */
  const stored = async (
    id: string,
  ): Promise<{
    summary: TraceSummary;
    segments: TelemetryEvent[][];
    legacy: boolean;
  } | null> => {
    const head = (await kv.get(headKey(id))) as
      | (Head & { events?: TelemetryEvent[] })
      | undefined;
    if (!head) return null;
    if (Array.isArray(head.events)) {
      const segments: TelemetryEvent[][] = [];
      for (let i = 0; i < head.events.length; i += segment)
        segments.push(head.events.slice(i, i + segment));
      return { summary: head.summary, segments, legacy: true };
    }
    const segments: TelemetryEvent[][] = [];
    for (let n = 0; n < head.segments; n++)
      segments.push(
        ((await kv.get(segKey(id, n))) as TelemetryEvent[] | undefined) ?? [],
      );
    return { summary: head.summary, segments, legacy: false };
  };

  const traceOf = async (e: TelemetryEvent): Promise<Live> => {
    const had = live.get(e.trace);
    if (had) return had;
    // A trace an earlier process began goes on where it was.
    const before = (await ids()).includes(e.trace)
      ? await stored(e.trace)
      : null;
    const s: Live = {
      summary: before?.summary ?? summaryOf(e),
      segments: before?.segments.length ?? 0,
      held: new Map(),
      dirty: new Set(),
      open: new Set(),
      here: new Set(),
    };
    if (before) {
      before.segments.forEach((events, n) => {
        for (const x of events) {
          if (x.kind === "begin") {
            s.root ??= x.span;
            s.open.add(x.span);
          } else if (x.kind === "end") s.open.delete(x.span);
        }
        // Segments already stored are written again only when they change.
        if (before.legacy) {
          s.held.set(n, events);
          s.dirty.add(n);
        } else if (n === s.segments - 1) s.held.set(n, events);
      });
      if (before.legacy) dirty.add(e.trace);
    }
    live.set(e.trace, s);
    return s;
  };

  const add = (s: Live, e: TelemetryEvent) => {
    const kept = s.summary.events;
    const ending = e.kind === "end" && s.open.has(e.span);
    if (kept >= maxEvents && !ending) {
      s.summary.dropped = (s.summary.dropped ?? 0) + 1;
      return;
    }
    let n = s.segments - 1;
    let tail = s.held.get(n);
    if (!tail || tail.length >= segment) {
      n = s.segments++;
      tail = [];
      s.held.set(n, tail);
      // The segment before it stays in memory only until it is stored.
      if (!s.dirty.has(n - 1)) s.held.delete(n - 1);
    }
    tail.push(e);
    s.dirty.add(n);
    s.summary.events = kept + 1;
    if (e.kind === "begin") {
      s.open.add(e.span);
      s.here.add(e.span);
      if (s.root === undefined) {
        s.root = e.span;
        s.summary = { ...s.summary, type: e.type, name: e.name };
        if (e.agent && !s.summary.agent) s.summary.agent = e.agent;
      }
    }
    if (e.kind === "end") {
      s.open.delete(e.span);
      s.here.delete(e.span);
      if (e.span === s.root) {
        s.summary.end = e.at;
        s.summary.status = e.status;
      }
    }
  };

  const store = async (id: string, s: Live) => {
    for (const n of [...s.dirty].sort((a, b) => a - b)) {
      await kv.put(segKey(id, n), s.held.get(n) ?? []);
      s.dirty.delete(n);
      if (n !== s.segments - 1) s.held.delete(n);
    }
    await kv.put(headKey(id), {
      summary: s.summary,
      segments: s.segments,
      ...(s.root === undefined ? {} : { root: s.root }),
    } satisfies Head);
  };

  const remove = async (id: string) => {
    const s = live.get(id);
    live.delete(id);
    dirty.delete(id);
    const segments =
      s?.segments ??
      ((await kv.get(headKey(id))) as Head | undefined)?.segments ??
      0;
    for (let n = 0; n < segments; n++) await kv.put(segKey(id, n), undefined);
    await kv.put(headKey(id), undefined);
  };

  const run = async () => {
    while (queue.length > 0) {
      const batch = queue.splice(0);
      const list = await ids();
      for (const e of batch) {
        add(await traceOf(e), e);
        dirty.add(e.trace);
        if (!list.includes(e.trace)) {
          list.push(e.trace);
          indexDirty = true;
        }
      }
      for (const id of [...dirty]) {
        const s = live.get(id);
        if (s) await store(id, s);
        dirty.delete(id);
      }
      for (const old of list.splice(0, Math.max(0, list.length - keep))) {
        indexDirty = true;
        await remove(old);
      }
      if (indexDirty) {
        await kv.put("index", list);
        indexDirty = false;
      }
      // Only recent traces stay in memory.
      while (live.size > keep) {
        const oldest = live.keys().next().value as string;
        if (dirty.has(oldest)) break;
        live.delete(oldest);
      }
    }
  };
  const pump = () => {
    running ??= run()
      .catch(() => undefined)
      .finally(() => {
        running = null;
        if (queue.length > 0) pump();
      });
  };

  const sink: TraceStore = {
    write(e) {
      queue.push(e);
      pump();
    },
    async flush() {
      while (running) await running;
    },
    async traces(q = {}) {
      await sink.flush();
      const out: TraceSummary[] = [];
      for (const id of [...(await ids())].reverse()) {
        const s = live.get(id);
        const head = s ?? ((await kv.get(headKey(id))) as Head | undefined);
        if (!head) continue;
        const { summary, root } = head;
        if (q.agent !== undefined && summary.agent !== q.agent) continue;
        const abandoned =
          root !== undefined && summary.end === undefined && !s?.here.has(root);
        out.push({ ...summary, ...(abandoned ? { abandoned } : {}) });
        if (out.length >= (q.limit ?? keep)) break;
      }
      return out;
    },
    async events(trace) {
      await sink.flush();
      return (await stored(trace))?.segments.flat() ?? [];
    },
    async tree(trace) {
      const events = await sink.events(trace);
      const here = live.get(trace)?.here;
      return tree(events, { running: (span) => here?.has(span) ?? false });
    },
  };
  return sink;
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
  /** Default: telemetryDefaults.otlp.intervalMs; 0: only by `batch` and on `flush`. */
  intervalMs?: number;
  /** Default: telemetryDefaults.otlp.openSpans. */
  openSpans?: number;
  /** A request that failed to send (it is not sent again). */
  onError?: (error: unknown) => void;
}

/**
 * Ended spans, with the points made inside them, as OTLP requests; a point
 * on its own goes as a span of no duration, and so does one that comes after
 * its span was sent (in it, as its child). Sent when `batch` spans are
 * ready, `intervalMs` after the first one waiting, and on `flush`. From
 * memory: what fails to send, or waits when the process ends, is lost.
 * `otlpExport` sends stored events, at least once.
 */
export function otlpSink(o: OtlpSinkOptions): TelemetrySink & {
  flush(): Promise<void>;
} {
  const service = o.service ?? telemetryDefaults.otlp.service;
  const batch = o.batch ?? telemetryDefaults.otlp.batch;
  const interval = o.intervalMs ?? telemetryDefaults.otlp.intervalMs;
  const max = o.openSpans ?? telemetryDefaults.otlp.openSpans;
  const spans = otlpSpans(max);
  let ready: OtlpSpan[] = [];
  let chain: Promise<void> = Promise.resolve();
  let timer: ReturnType<typeof setTimeout> | null = null;
  const failed = (e: unknown) => {
    try {
      o.onError?.(e);
    } catch {
      // Reporting a failure does not change what happens.
    }
  };
  const send = () => {
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    if (ready.length === 0) return;
    const batched = ready;
    ready = [];
    chain = chain
      .then(() => o.send(otlpRequest(batched, { service })))
      .catch(failed);
  };
  const later = () => {
    if (timer || interval <= 0 || ready.length === 0) return;
    timer = setTimeout(send, interval);
    // A waiting batch does not keep the process alive.
    (timer as { unref?: () => void }).unref?.();
  };
  return {
    write(e) {
      const span = spans.take(e);
      if (!span) return;
      ready.push(span);
      if (ready.length >= batch) send();
      else later();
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
