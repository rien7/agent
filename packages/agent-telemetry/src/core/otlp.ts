/**
 * Spans as OTLP/JSON (`ExportTraceServiceRequest`), so any OpenTelemetry
 * collector or backend can take them. Every fact goes as `agent.<key>`
 * (objects and mixed arrays as JSON text); the kit's turn, model and tool
 * spans also carry the GenAI conventions' names:
 *
 * | type | span name | `gen_ai.operation.name` | also |
 * | --- | --- | --- | --- |
 * | `turn` | `invoke_agent <agent>` | `invoke_agent` | `gen_ai.agent.name`, `gen_ai.conversation.id`, usage |
 * | `model` | `chat <model>` | `chat` | `gen_ai.request.model`, `gen_ai.provider.name`, `gen_ai.response.finish_reasons`, usage |
 * | `tool` | `execute_tool <tool>` | `execute_tool` | `gen_ai.tool.name`, `gen_ai.tool.call.id` |
 * | `agent` | `invoke_agent <name>` | `invoke_agent` | `gen_ai.agent.name` (its kind), `gen_ai.request.model` |
 *
 * Usage is read from `tokens.input` / `tokens.output`. A point inside a
 * span is a span event; a point on its own is a span of no duration. Ids
 * must be hex (32 for traces, 16 for spans), as `createTelemetry` makes them.
 *
 * Pure: no IO.
 */

import type { SpanNode } from "./tree.ts";
import {
  type PointEvent,
  type SpanBegin,
  spanTypes,
  type TelemetryEvent,
  type Value,
} from "./types.ts";

type AnyValue =
  | { stringValue: string }
  | { boolValue: boolean }
  | { intValue: string }
  | { doubleValue: number }
  | { arrayValue: { values: AnyValue[] } };

export interface OtlpKeyValue {
  key: string;
  value: AnyValue;
}

export interface OtlpSpan {
  traceId: string;
  spanId: string;
  parentSpanId?: string;
  name: string;
  /** 1 internal, 3 client. */
  kind: number;
  startTimeUnixNano: string;
  endTimeUnixNano: string;
  attributes: OtlpKeyValue[];
  events: { timeUnixNano: string; name: string; attributes: OtlpKeyValue[] }[];
  links: { traceId: string; spanId: string }[];
  /** 0 unset, 2 error. */
  status: { code: number; message?: string };
}

export interface OtlpRequest {
  resourceSpans: {
    resource: { attributes: OtlpKeyValue[] };
    scopeSpans: { scope: { name: string }; spans: OtlpSpan[] }[];
  }[];
}

const nanos = (iso: string) =>
  (BigInt(Date.parse(iso)) * 1_000_000n).toString();

function anyValue(v: Value): AnyValue {
  if (typeof v === "string") return { stringValue: v };
  if (typeof v === "boolean") return { boolValue: v };
  if (typeof v === "number")
    return Number.isInteger(v) ? { intValue: String(v) } : { doubleValue: v };
  if (Array.isArray(v) && v.every((x) => typeof x === "string"))
    return { arrayValue: { values: v.map((x) => ({ stringValue: x })) } };
  return { stringValue: JSON.stringify(v) };
}

const kv = (key: string, v: Value | undefined): OtlpKeyValue[] =>
  v === undefined || v === null ? [] : [{ key, value: anyValue(v) }];

const facts = (attrs: Readonly<Record<string, Value>>) =>
  Object.entries(attrs).flatMap(([k, v]) => kv(`agent.${k}`, v));

const str = (v: Value | undefined) => (typeof v === "string" ? v : undefined);

function usage(attrs: Readonly<Record<string, Value>>): OtlpKeyValue[] {
  return [
    ...kv("gen_ai.usage.input_tokens", attrs["tokens.input"]),
    ...kv("gen_ai.usage.output_tokens", attrs["tokens.output"]),
  ];
}

/** One ended span as an OTLP span. */
export function otlpSpan(node: SpanNode): OtlpSpan {
  const a = node.attrs;
  let name = node.type === node.name ? node.type : `${node.type} ${node.name}`;
  let kind = 1;
  const gen: OtlpKeyValue[] = [];
  if (node.type === spanTypes.turn) {
    name = `invoke_agent ${node.agent ?? node.name}`;
    gen.push(
      ...kv("gen_ai.operation.name", "invoke_agent"),
      ...kv("gen_ai.agent.name", node.agent),
      ...kv("gen_ai.conversation.id", str(a.conversation)),
      ...usage(a),
    );
  } else if (node.type === spanTypes.model) {
    name = `chat ${node.name}`;
    kind = 3;
    gen.push(
      ...kv("gen_ai.operation.name", "chat"),
      ...kv("gen_ai.request.model", node.name),
      ...kv("gen_ai.provider.name", str(a.provider)),
      ...kv(
        "gen_ai.response.finish_reasons",
        str(a.stop) ? [str(a.stop) as string] : undefined,
      ),
      ...usage(a),
    );
  } else if (node.type === spanTypes.agent) {
    name = `invoke_agent ${node.name}`;
    gen.push(
      ...kv("gen_ai.operation.name", "invoke_agent"),
      ...kv("gen_ai.agent.name", node.name),
      ...kv("gen_ai.request.model", str(a.model)),
    );
  } else if (node.type === spanTypes.tool) {
    name = `execute_tool ${node.name}`;
    gen.push(
      ...kv("gen_ai.operation.name", "execute_tool"),
      ...kv("gen_ai.tool.name", node.name),
      ...kv("gen_ai.tool.call.id", str(a.call)),
    );
  }
  if (
    node.agent &&
    node.type !== spanTypes.turn &&
    node.type !== spanTypes.agent
  )
    gen.push(...kv("gen_ai.agent.name", node.agent));
  const error = node.status === "error" || node.status === "aborted";
  return {
    traceId: node.trace,
    spanId: node.span,
    ...(node.parent ? { parentSpanId: node.parent } : {}),
    name,
    kind,
    startTimeUnixNano: nanos(node.start),
    endTimeUnixNano: nanos(node.end ?? node.start),
    attributes: [
      ...gen,
      ...kv("agent.type", node.type),
      ...(error ? kv("error.type", str(a.outcome) ?? node.status) : []),
      ...facts(a),
    ],
    events: node.points.map((p) => ({
      timeUnixNano: nanos(p.at),
      name: p.type,
      attributes: facts(p.attrs),
    })),
    links: (node.links ?? []).map((l) => ({
      traceId: l.trace,
      spanId: l.span,
    })),
    status: error
      ? {
          code: 2,
          ...(node.error ? { message: node.error } : {}),
        }
      : { code: 0 },
  };
}

/** A point on its own, as a span of no duration. */
export function otlpPoint(p: PointEvent): OtlpSpan {
  return otlpSpan({
    trace: p.trace,
    span: p.id,
    // A point whose span was sent goes in it, as its child.
    ...(p.span ? { parent: p.span } : {}),
    type: p.type,
    name: p.type,
    ...(p.agent ? { agent: p.agent } : {}),
    start: p.at,
    end: p.at,
    status: "ok",
    attrs: p.attrs,
    points: [],
    children: [],
  });
}

/**
 * Turns events, in order, into OTLP spans: `take` gives the span an event
 * completes. That is an end's, with the points made inside it, or a point's
 * own when it is in no open span. Holds at most `max` open spans; past it the
 * oldest is let go, and its end gives nothing.
 */
export function otlpSpans(max = Number.POSITIVE_INFINITY): {
  take(e: TelemetryEvent): OtlpSpan | null;
} {
  const open = new Map<string, { begin: SpanBegin; points: PointEvent[] }>();
  return {
    take(e) {
      if (e.kind === "begin") {
        open.set(e.span, { begin: e, points: [] });
        if (open.size > max) open.delete(open.keys().next().value as string);
        return null;
      }
      const s = e.span ? open.get(e.span) : undefined;
      if (e.kind === "point") {
        if (!s) return otlpPoint(e);
        s.points.push(e);
        return null;
      }
      if (!s) return null;
      open.delete(e.span);
      const b = s.begin;
      return otlpSpan({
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
      });
    },
  };
}

export function otlpRequest(
  spans: readonly OtlpSpan[],
  o: { service: string; scope?: string },
): OtlpRequest {
  return {
    resourceSpans: [
      {
        resource: { attributes: kv("service.name", o.service) },
        scopeSpans: [
          {
            scope: { name: o.scope ?? "@rien7/agent/telemetry" },
            spans: [...spans],
          },
        ],
      },
    ],
  };
}
