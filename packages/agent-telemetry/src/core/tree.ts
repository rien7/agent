/**
 * The stream as a tree: spans with their points and children, in the
 * order they began. A span whose parent is not among the events is a root;
 * a point whose span is unknown, or that has none, stands alone.
 *
 * Pure: no IO.
 */

import type {
  Attrs,
  PointEvent,
  SpanRef,
  SpanStatus,
  TelemetryEvent,
} from "./types.ts";

export interface SpanNode {
  trace: string;
  span: string;
  parent?: string;
  type: string;
  name: string;
  agent?: string;
  start: string;
  /** Absent: not ended (yet; see `abandoned`). */
  end?: string;
  /** It has no end and will have none: whoever recorded it is gone. Only where that is known (`TreeOptions.running`). */
  abandoned?: true;
  status?: SpanStatus;
  error?: string;
  links?: readonly SpanRef[];
  /** The begin's facts with the end's over them. */
  attrs: Attrs;
  points: PointEvent[];
  children: SpanNode[];
}

export interface Tree {
  roots: SpanNode[];
  /** Points on their own, or in a span not among the events. */
  points: PointEvent[];
}

export interface TreeOptions {
  /** Whether a span without an end is still being recorded. Absent: unknown, and none is called abandoned. */
  running?: (span: string) => boolean;
}

export function tree(
  events: readonly TelemetryEvent[],
  o: TreeOptions = {},
): Tree {
  const nodes = new Map<string, SpanNode>();
  const order: SpanNode[] = [];
  for (const e of events) {
    if (e.kind !== "begin" || nodes.has(e.span)) continue;
    const n: SpanNode = {
      trace: e.trace,
      span: e.span,
      ...(e.parent ? { parent: e.parent } : {}),
      type: e.type,
      name: e.name,
      ...(e.agent ? { agent: e.agent } : {}),
      start: e.at,
      ...(e.links?.length ? { links: e.links } : {}),
      attrs: { ...e.attrs },
      points: [],
      children: [],
    };
    nodes.set(e.span, n);
    order.push(n);
  }
  const loose: PointEvent[] = [];
  for (const e of events) {
    if (e.kind === "end") {
      const n = nodes.get(e.span);
      if (!n || n.end !== undefined) continue;
      n.end = e.at;
      n.status = e.status;
      if (e.error !== undefined) n.error = e.error;
      n.attrs = { ...n.attrs, ...e.attrs };
    } else if (e.kind === "point") {
      const n = e.span ? nodes.get(e.span) : undefined;
      if (n) n.points.push(e);
      else loose.push(e);
    }
  }
  if (o.running)
    for (const n of order)
      if (n.end === undefined && !o.running(n.span)) n.abandoned = true;
  const roots: SpanNode[] = [];
  for (const n of order) {
    const p = n.parent ? nodes.get(n.parent) : undefined;
    if (p && p !== n) p.children.push(n);
    else roots.push(n);
  }
  return { roots, points: loose };
}
