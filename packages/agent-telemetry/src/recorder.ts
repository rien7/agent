/**
 * The recorder: one `Telemetry` per host, given to the kit (and to anything
 * else that records). It stamps events with ids and times, keeps texts as
 * blobs when the content level is `full`, and hands each event to every
 * sink. A sink that throws is ignored, as is a blob store that fails: what
 * is recorded never changes what happens.
 *
 * It is the one place secrets are taken out: every text of an event and every
 * blob goes through `scrub` here, whoever records it, so no sink is given a
 * token-shaped string. Whoever records need not mask anything first.
 */

import { errorShape, maskDeep, maskTokens } from "@rien7/agent-tools";

import { blobRef } from "./core/hash.ts";
import type {
  Attrs,
  BlobRef,
  ContentLevel,
  SpanRef,
  SpanStatus,
  TelemetryEvent,
  Value,
} from "./core/types.ts";
import { telemetryDefaults } from "./defaults.ts";

/** Where events go. `write` must not block: queue, and finish in `flush`. */
export interface TelemetrySink {
  write(event: TelemetryEvent): void;
  flush?(): Promise<void>;
}

/** Where blobs go; `put` of an id already there may do nothing. */
export interface BlobStore {
  put(id: string, text: string): Promise<void>;
  get(id: string): Promise<string | null>;
}

export interface BeginOptions {
  type: string;
  name: string;
  agent?: string;
  /** The span it is in; absent or null: a span at the top of its trace. */
  parent?: SpanRef | null;
  /** The trace of a span at the top; absent: a new trace. Ignored with a parent. */
  trace?: string;
  links?: readonly SpanRef[];
  attrs?: Attrs;
  /** ISO time; default now. */
  at?: string;
}

export interface EndOptions {
  status?: SpanStatus;
  error?: string;
  attrs?: Attrs;
  at?: string;
}

export interface PointOptions {
  type: string;
  agent?: string;
  /** The span it happened in; absent or null: on its own, in a trace of its own. */
  in?: SpanRef | null;
  attrs?: Attrs;
  at?: string;
}

export interface Telemetry {
  readonly content: ContentLevel;
  begin(o: BeginOptions): SpanRef;
  end(span: SpanRef, o?: EndOptions): void;
  point(o: PointOptions): void;
  /** Keep a text as a blob: only at `full` with a blob store; otherwise undefined. */
  blob(text: string): BlobRef | undefined;
  /** Sinks and blobs written so far are stored. */
  flush(): Promise<void>;
}

export interface TelemetryOptions {
  sinks: readonly TelemetrySink[];
  /** Default: telemetryDefaults.telemetry.content. */
  content?: ContentLevel;
  /** Needed for `full`; without it texts are not kept. */
  blobs?: BlobStore;
  /** Takes out more of a text than token-shaped strings, which always go (`maskTokens`): a host's own secrets, say. One that throws leaves nothing of the text. */
  scrub?: (text: string) => string;
  now?: () => Date;
  /** Random hex ids: 32 characters for traces, 16 for spans and points. */
  ids?: { trace(): string; span(): string };
}

const hex = (bytes: number) => () => {
  const b = new Uint8Array(bytes);
  crypto.getRandomValues(b);
  let s = "";
  for (const x of b) s += x.toString(16).padStart(2, "0");
  return s;
};

const defaultIds = { trace: hex(16), span: hex(8) };

export function createTelemetry(o: TelemetryOptions): Telemetry {
  const content = o.content ?? telemetryDefaults.telemetry.content;
  const now = () => (o.now ? o.now() : new Date()).toISOString();
  const ids = o.ids ?? defaultIds;
  const sinks = [...o.sinks];
  const blobs = content === "full" ? o.blobs : undefined;
  const kept = new Set<string>();
  let pending: Promise<unknown> = Promise.resolve();
  const clean = (text: string) => {
    const masked = maskTokens(text);
    if (!o.scrub) return masked;
    try {
      return o.scrub(masked);
    } catch {
      return "";
    }
  };
  /** Facts as they are kept: scrubbed, and with an error's shape to group it by. */
  const facts = (attrs: Attrs | undefined, error?: unknown): Attrs => {
    const kept = maskDeep({ ...attrs }, clean) as Record<string, Value>;
    if (typeof error === "string" && kept["error.shape"] === undefined)
      kept["error.shape"] = errorShape(clean(error));
    return kept;
  };
  const write = (e: TelemetryEvent) => {
    for (const s of sinks) {
      try {
        s.write(e);
      } catch {
        // A sink does not change what happens.
      }
    }
  };
  return {
    content,
    begin(b) {
      const ref = {
        trace: b.parent?.trace ?? b.trace ?? ids.trace(),
        span: ids.span(),
      };
      write({
        kind: "begin",
        trace: ref.trace,
        span: ref.span,
        ...(b.parent ? { parent: b.parent.span } : {}),
        at: b.at ?? now(),
        ...(b.agent ? { agent: b.agent } : {}),
        type: b.type,
        name: clean(b.name),
        ...(b.links?.length ? { links: [...b.links] } : {}),
        attrs: facts(b.attrs),
      });
      return ref;
    },
    end(span, e = {}) {
      write({
        kind: "end",
        trace: span.trace,
        span: span.span,
        at: e.at ?? now(),
        status: e.status ?? "ok",
        ...(e.error === undefined ? {} : { error: clean(e.error) }),
        attrs: facts(e.attrs, e.error),
      });
    },
    point(p) {
      write({
        kind: "point",
        trace: p.in?.trace ?? ids.trace(),
        id: ids.span(),
        ...(p.in ? { span: p.in.span } : {}),
        at: p.at ?? now(),
        ...(p.agent ? { agent: p.agent } : {}),
        type: p.type,
        attrs: facts(p.attrs, p.attrs?.error),
      });
    },
    blob(given) {
      if (!blobs) return undefined;
      const text = clean(given);
      const ref = blobRef(text);
      if (!kept.has(ref.blob)) {
        kept.add(ref.blob);
        if (kept.size > 10_000)
          kept.delete(kept.values().next().value as string);
        pending = pending
          .then(() => blobs.put(ref.blob, text))
          .catch(() => {
            kept.delete(ref.blob);
          });
      }
      return ref;
    },
    async flush() {
      await pending;
      await Promise.allSettled(sinks.map((s) => s.flush?.()));
    },
  };
}

/** Records nothing: what the kit uses without a recorder. */
export const noTelemetry: Telemetry = {
  content: "none",
  begin: () => ({ trace: "", span: "" }),
  end: () => undefined,
  point: () => undefined,
  blob: () => undefined,
  flush: async () => undefined,
};
