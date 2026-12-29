/**
 * `otlpExport`: a trace store's events to an OTLP collector, at least once.
 *
 * It reads what the store holds after a cursor it keeps in a key-value store,
 * and moves the cursor only when the collector took a request, or refused it
 * for good. A collector that is down, or a process that ends, costs nothing
 * the store still holds.
 */

import {
  type OtlpRequest,
  type OtlpSpan,
  otlpRequest,
  otlpSpans,
} from "./core/otlp.ts";
import { telemetryDefaults } from "./defaults.ts";
import type { TelemetrySink } from "./recorder.ts";
import type { KeyValue, TraceStore } from "./sinks.ts";

/** What the collector answered. */
export interface OtlpReply {
  /** The HTTP status. */
  status: number;
  /** The `Retry-After` header: seconds, or a date. */
  retryAfter?: string | number | null;
}

/** Spans the collector refused for good, or that could not be sent at all. */
export interface OtlpDrop {
  /** ISO time. */
  at: string;
  spans: number;
  /** The collector's status; absent: the span could not be made into OTLP. */
  status?: number;
}

export interface OtlpExportOptions {
  /** The store events are read from: the one the recorder writes to, not a second one over its kv. */
  store: Pick<TraceStore, "traces" | "events">;
  /** Where the cursor is kept, under `otlp/<name>`; the store's own kv will do. */
  cursor: KeyValue;
  /** Tells exports with cursors in one kv apart. Default: telemetryDefaults.otlpExport.name. */
  name?: string;
  /**
   * Send one request (POST it to `<collector>/v1/traces` as JSON, say) and
   * say what the collector answered. A throw is a failure to reach it.
   */
  send(
    request: OtlpRequest,
    o: { signal: AbortSignal },
  ): Promise<OtlpReply> | OtlpReply;
  /** Default: telemetryDefaults.otlp.service. */
  service?: string;
  /** Default: telemetryDefaults.otlp.batch. */
  batch?: number;
  /** Default: telemetryDefaults.otlp.intervalMs; 0: no timers, only `flush` sends. */
  intervalMs?: number;
  /** Default: telemetryDefaults.otlpExport.timeoutMs. */
  timeoutMs?: number;
  /** Default: telemetryDefaults.otlpExport.retryMs. */
  retryMs?: number;
  /** Default: telemetryDefaults.otlpExport.retryMaxMs. */
  retryMaxMs?: number;
  /** A try that failed; the same spans are sent again at `retryAt` or later. */
  onError?: (error: unknown, next: { retryAt: string }) => void;
  /** Spans given up on; the cursor's record counts them too (`state`). */
  onDrop?: (drop: OtlpDrop) => void;
  now?: () => Date;
}

export interface OtlpExportState {
  /** Every span given up on since the cursor began, and the last time. */
  dropped: { spans: number; last?: OtlpDrop };
  /** Tries failed in a row. */
  failures: number;
  /** Nothing is sent before this (ISO). */
  retryAt?: string;
}

/** A sink only to hear that there is something new: events are read from the store. */
export interface OtlpExport extends TelemetrySink {
  /**
   * Sends everything the store holds past the cursor. After a failure it
   * sends nothing until the wait is over: the events stay in the store.
   */
  flush(): Promise<void>;
  state(): Promise<OtlpExportState>;
  /** Stops for good, after the request being sent. */
  close(): Promise<void>;
}

/** Events of one trace handled; `at` tells it from a later trace of the same id. */
interface Position {
  n: number;
  at: string;
}
interface Cursor {
  traces: Record<string, Position>;
  dropped: OtlpExportState["dropped"];
}

/** A span to send, and where its trace's position is once it is sent. */
interface Item {
  trace: string;
  position: Position;
  /** null: it could not be made. */
  span: OtlpSpan | null;
}

/** Statuses that will never turn into a success. */
const refused = new Set([400, 413, 422]);
const TOO_LARGE = 413;

const cursorOf = (v: unknown): Cursor => {
  const c = v as Partial<Cursor> | undefined;
  return {
    traces: { ...c?.traces },
    dropped: c?.dropped ?? { spans: 0 },
  };
};

/** `Retry-After` in milliseconds from `now`; 0 without a readable one. */
function waitAsked(v: OtlpReply["retryAfter"], now: number): number {
  if (v === undefined || v === null || v === "") return 0;
  const seconds = Number(v);
  const ms = Number.isNaN(seconds)
    ? Date.parse(String(v)) - now
    : seconds * 1000;
  return ms > 0 ? ms : 0;
}

class Unsent extends Error {
  constructor(
    status: number,
    readonly waitMs: number,
  ) {
    super(`the collector answered ${status}`);
  }
}

/**
 * Give it to the recorder after its store: `sinks: [store, otlpExport({ store,
 * cursor: kv, send })]`. It looks at the store `intervalMs` after it was made
 * and after an event was written, and on `flush`. Spans go as `otlpSink` sends
 * them.
 *
 * - 2xx: the cursor moves past what was sent, and it is not sent again.
 * - 400, 413, 422: those spans are given up on and counted, and the cursor
 *   moves past them. A 413 of several spans is sent again in halves first.
 * - Anything else, a throw or a timeout: the cursor stays, and the next try
 *   waits `retryMs`, doubled with each failure, or what `Retry-After` says,
 *   at most `retryMaxMs`.
 *
 * A process that ends between an answer and the cursor's write sends that
 * request again: the spans have the same ids. The store is the buffer: a
 * trace it lets go of before the collector is back is not sent. One export
 * per name at a time.
 */
export function otlpExport(o: OtlpExportOptions): OtlpExport {
  const key = `otlp/${o.name ?? telemetryDefaults.otlpExport.name}`;
  const service = o.service ?? telemetryDefaults.otlp.service;
  const batch = Math.max(1, o.batch ?? telemetryDefaults.otlp.batch);
  const interval = o.intervalMs ?? telemetryDefaults.otlp.intervalMs;
  const timeoutMs = o.timeoutMs ?? telemetryDefaults.otlpExport.timeoutMs;
  const retryMs = o.retryMs ?? telemetryDefaults.otlpExport.retryMs;
  const retryMaxMs = o.retryMaxMs ?? telemetryDefaults.otlpExport.retryMaxMs;
  const now = o.now ?? (() => new Date());
  let cursor: Cursor | null = null;
  /** The cursor in memory is ahead of the one kept. */
  let unsaved = false;
  /** Traces with nothing past the cursor, by what their summary said then. */
  const seen = new Map<string, string>();
  /** Spans in the next request: fewer after a 413, until what was too large is found or the look ends. */
  let size = batch;
  let failures = 0;
  let retryAt = 0;
  let closed = false;
  let running: Promise<void> | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;

  const tell = (fn: () => void) => {
    try {
      fn();
    } catch {
      // Reporting does not change what happens.
    }
  };

  const save = async (c: Cursor) => {
    await o.cursor.put(key, c);
    unsaved = false;
  };

  const post = async (spans: OtlpSpan[]): Promise<OtlpReply> => {
    const stop = new AbortController();
    let late: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        o.send(otlpRequest(spans, { service }), { signal: stop.signal }),
        new Promise<never>((_, reject) => {
          late = setTimeout(() => {
            reject(new Error(`no answer in ${timeoutMs} ms`));
            stop.abort();
          }, timeoutMs);
        }),
      ]);
    } finally {
      clearTimeout(late);
    }
  };

  /** Moves the cursor past `items`, and counts what was given up on. */
  const pass = async (
    c: Cursor,
    items: readonly Item[],
    lost: { spans: number; status?: number },
  ) => {
    for (const i of items) c.traces[i.trace] = i.position;
    if (lost.spans > 0) {
      const last: OtlpDrop = { at: now().toISOString(), ...lost };
      c.dropped = { spans: c.dropped.spans + lost.spans, last };
      tell(() => o.onDrop?.(last));
    }
    unsaved = true;
    await save(c);
  };

  /** Sends `items` in order, taking out what is done with. Throws on a failure. */
  const drain = async (c: Cursor, items: Item[]) => {
    while (items.length > 0 && !closed) {
      const part = items.slice(0, size);
      const spans = part.flatMap((i) => (i.span ? [i.span] : []));
      const unmade = part.length - spans.length;
      if (spans.length > 0) {
        const reply = await post(spans);
        const ok = reply.status >= 200 && reply.status < 300;
        if (!ok && !refused.has(reply.status))
          throw new Unsent(
            reply.status,
            waitAsked(reply.retryAfter, now().getTime()),
          );
        if (reply.status === TOO_LARGE && part.length > 1) {
          size = Math.ceil(part.length / 2);
          continue;
        }
        if (!ok) {
          items.splice(0, part.length);
          await pass(c, part, {
            spans: spans.length + unmade,
            status: reply.status,
          });
          size = batch;
          continue;
        }
      }
      items.splice(0, part.length);
      await pass(c, part, { spans: unmade });
    }
  };

  const look = async () => {
    cursor ??= cursorOf(await o.cursor.get(key));
    const c = cursor;
    if (unsaved) await save(c);
    size = batch;
    const all = await o.store.traces({ limit: Number.MAX_SAFE_INTEGER });
    const held = new Set(all.map((t) => t.trace));
    for (const id of Object.keys(c.traces))
      if (!held.has(id)) delete c.traces[id];
    for (const id of seen.keys()) if (!held.has(id)) seen.delete(id);

    const items: Item[] = [];
    const looked = new Map<string, string>();
    const done = () => {
      if (items.length > 0) return;
      for (const [id, at] of looked) seen.set(id, at);
      looked.clear();
    };
    for (const t of all.reverse()) {
      const stamp = `${t.at} ${t.events}`;
      if (seen.get(t.trace) === stamp) continue;
      const events = await o.store.events(t.trace);
      const was = c.traces[t.trace];
      // Another trace under its id, or one that lost its end: from its start.
      const from = was && was.at === t.at && was.n <= events.length ? was.n : 0;
      const spans = otlpSpans(telemetryDefaults.otlp.openSpans);
      for (const [n, e] of events.entries()) {
        let span: OtlpSpan | null;
        try {
          span = spans.take(e);
          if (!span) continue;
        } catch {
          // An event no OTLP can be made of does not hold up the rest.
          span = null;
        }
        if (n < from) continue;
        items.push({
          trace: t.trace,
          position: { n: n + 1, at: t.at },
          span,
        });
        if (items.length >= batch) await drain(c, items);
        if (closed) return;
      }
      looked.set(t.trace, stamp);
      done();
    }
    await drain(c, items);
    done();
  };

  const run = (): Promise<void> => {
    running ??= look()
      .then(
        () => {
          failures = 0;
          retryAt = 0;
        },
        (error) => {
          const wait = Math.min(
            retryMaxMs,
            Math.max(
              retryMs * 2 ** Math.min(failures, 30),
              error instanceof Unsent ? error.waitMs : 0,
            ),
          );
          failures++;
          retryAt = now().getTime() + wait;
          tell(() =>
            o.onError?.(error, { retryAt: new Date(retryAt).toISOString() }),
          );
          later();
        },
      )
      .finally(() => {
        running = null;
      });
    return running;
  };

  const waiting = () => Math.max(0, retryAt - now().getTime());
  const later = () => {
    if (timer || closed || interval <= 0) return;
    timer = setTimeout(
      () => {
        timer = null;
        // Not yet: a timer set before a failure.
        if (waiting() > 0) later();
        else void run();
      },
      Math.max(interval, waiting()),
    );
    // What waits is stored: it does not keep the process alive.
    (timer as { unref?: () => void }).unref?.();
  };

  // What an earlier process left.
  later();

  return {
    write: later,
    async flush() {
      // What is running may have looked already.
      while (running) await running;
      if (closed || waiting() > 0) return;
      await run();
    },
    async state() {
      const c = cursor ?? cursorOf(await o.cursor.get(key));
      return {
        dropped: structuredClone(c.dropped),
        failures,
        ...(retryAt > 0 ? { retryAt: new Date(retryAt).toISOString() } : {}),
      };
    },
    async close() {
      closed = true;
      if (timer) clearTimeout(timer);
      timer = null;
      await running;
    },
  };
}
