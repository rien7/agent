/**
 * Telemetry events: what happened, as facts, in one flat stream. A span is
 * a `begin` and an `end` with the same `span` id; a `point` is a moment,
 * inside a span (`span`) or on its own. Every event names its `trace`; a
 * span's `parent` is another span of the same trace, its `links` spans of
 * other traces. The tree is rebuilt from the stream (`tree.ts`).
 *
 * Events are plain JSON. Content beyond facts is the recorder's choice
 * (`ContentLevel`); large texts are kept apart as blobs and named by a
 * `BlobRef`.
 *
 * Pure: no IO.
 */

/** A JSON value. */
export type Value =
  | string
  | number
  | boolean
  | null
  | readonly Value[]
  | { readonly [key: string]: Value };

export type Attrs = Readonly<Record<string, Value>>;

/** A text kept as a blob: its id in the blob store and its length. */
export type BlobRef = {
  readonly blob: string;
  readonly chars: number;
};

/**
 * What is kept besides facts:
 * - `none`: facts only (names, ids, outcomes, times, sizes, counts);
 * - `masked`: also masked inputs and one-line summaries;
 * - `full`: also whole texts (what was sent, what came back), as blobs.
 * Secrets masked at the source stay masked at every level.
 */
export type ContentLevel = "none" | "masked" | "full";

export interface SpanRef {
  readonly trace: string;
  readonly span: string;
}

export type SpanStatus = "ok" | "error" | "aborted";

interface Base {
  trace: string;
  /** ISO time. */
  at: string;
  /** The agent it is about, when there is one. */
  agent?: string;
}

export interface SpanBegin extends Base {
  kind: "begin";
  span: string;
  parent?: string;
  /** What kind of span (`turn`, `tool`, `model`…). */
  type: string;
  /** Which one (the tool's name, the model's). */
  name: string;
  links?: readonly SpanRef[];
  attrs: Attrs;
}

export interface SpanEnd extends Base {
  kind: "end";
  span: string;
  status: SpanStatus;
  error?: string;
  /** Facts known at the end; they add to the begin's. */
  attrs: Attrs;
}

export interface PointEvent extends Base {
  kind: "point";
  id: string;
  /** The span it happened in; absent: on its own. */
  span?: string;
  type: string;
  attrs: Attrs;
}

export type TelemetryEvent = SpanBegin | SpanEnd | PointEvent;

/** Span types the kit records; `otlp.ts` maps the first three to GenAI operations. */
export const spanTypes = {
  /** One send of a turn (a resend is another span in the same trace). */
  turn: "turn",
  /** One model call. */
  model: "model",
  /** One tool call. */
  tool: "tool",
  /** Idle work. */
  background: "background",
  /** A sub-agent of the agent, as its runtime reports it. */
  agent: "agent",
} as const;
