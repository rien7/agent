/**
 * Lineage: per-line provenance, kept by the system instead of in the text.
 *
 * Every write to the notes carries an {@link Attribution} (which turn or
 * upkeep job wrote it, on whose behalf, from which messages). Comparing the
 * snapshot before and after a write tells which lines are new; a new line
 * gets the write's attribution. Lines whose identity survives (unchanged,
 * moved, reformatted, rewritten verbatim) keep their metadata. A new line that
 * closely resembles lines the same write removed records them as
 * `derivedFrom`, so an edit keeps the chain back to the original evidence.
 *
 * Pure: no IO.
 */

import { memoryDefaults } from "../defaults.ts";
import {
  type Occurrence,
  occurrences,
  type Snapshot,
  similarity,
} from "./lines.ts";

export type Author = "owner" | "agent" | "system";

/** When the message behind a write was sent, in its own time zone (not when the note was saved). */
export interface Anchor {
  at: string;
  timeZone: string;
}

export interface Attribution {
  /** What performed the write. */
  kind: "turn" | "job" | "owner" | "system";
  /** Id of that turn, job or edit. */
  id: string;
  author: Author;
  /** ISO time of the write. */
  at: string;
  /** References to the records that prompted the write (messages, tool calls…). */
  evidence?: readonly string[];
  anchors?: readonly Anchor[];
}

export interface LineMeta {
  lineId: string;
  origin: Attribution;
  author: Author;
  /** Line ids this line replaced (an edit, a merge or a split). */
  derivedFrom?: string[];
  anchors: Anchor[];
  /** Last time an upkeep job confirmed the line still holds. Cleared by any edit. */
  confirmedAt?: string;
  verdict?: "verified" | "unsourced";
  /**
   * On a line a person wrote: the notes they wrote it in, which keep it as
   * it is (the guard). A copy an agent made elsewhere is not among them.
   */
  notes?: string[];
  /** Set on a tombstone: the line left the notes at this time. */
  retiredAt?: string;
}

/** Whether a person made this write (or it was made in their name). */
export const byPerson = (a: Pick<Attribution, "kind" | "author">): boolean =>
  a.kind === "owner" || a.author === "owner";

/** Whether a line is a person's: the guard keeps it from turns and jobs. */
export const ownersLine = (m: Pick<LineMeta, "origin" | "author">): boolean =>
  m.author === "owner" || byPerson(m.origin);

export interface LineageOptions {
  /** Minimum similarity for a new line to count as derived from a removed one. */
  derivedThreshold: number;
  /** At most this many `derivedFrom` entries per line. */
  maxDerived: number;
  /** At most this many anchors kept per line. */
  maxAnchors: number;
}

export const defaultLineageOptions: LineageOptions = memoryDefaults.lineage;

export interface LineageResult {
  /** Metadata for every content line in `after`. */
  meta: Map<string, LineMeta>;
  added: string[];
  /** Lines present before and gone after; keep their metadata as tombstones for restore and chains. */
  retired: LineMeta[];
}

/**
 * Carry line metadata across one write.
 *
 * `prev` is the metadata that described `before`; entries for lines absent
 * from `before` are ignored, so callers can pass a superset (tombstones
 * included: a line restored verbatim gets its old metadata back). Except a
 * person's line they took out: put back by a turn or a job, it is that
 * writer's, or an agent could write in the person's name.
 */
export function lineage(
  prev: ReadonlyMap<string, LineMeta>,
  before: Snapshot,
  after: Snapshot,
  attribution: Attribution,
  options: LineageOptions = defaultLineageOptions,
): LineageResult {
  const beforeOcc = occurrences(before);
  const afterOcc = occurrences(after);

  const person = byPerson(attribution);
  /** A person's line after a write of theirs: also in the notes they added it to, no longer in those they took it from. */
  const inNotes = (m: LineMeta, id: string, occ: readonly Occurrence[]) => {
    if (!ownersLine(m)) return m;
    const now = pathsOf(occ);
    const was = pathsOf(beforeOcc.get(id) ?? []);
    const theirs = m.notes ?? was;
    return {
      ...m,
      notes: now.filter((p) => theirs.includes(p) || !was.includes(p)),
    };
  };

  const removed: { id: string; path: string; norm: string }[] = [];
  for (const [id, occ] of beforeOcc) {
    if (afterOcc.has(id)) continue;
    const first = occ[0];
    if (first) removed.push({ id, path: first.path, norm: first.line.norm });
  }

  const meta = new Map<string, LineMeta>();
  const added: string[] = [];
  for (const [id, occ] of afterOcc) {
    const kept = prev.get(id);
    if (kept && (beforeOcc.has(id) || person || !ownersLine(kept))) {
      meta.set(id, person ? inNotes(kept, id, occ) : kept);
      continue;
    }
    const first = occ[0] as (typeof occ)[number];
    const derived = derive(first.path, first.line.norm, removed, options);
    const anchors = mergeAnchors(
      [
        ...(attribution.anchors ?? []),
        ...derived.flatMap((d) => prev.get(d)?.anchors ?? []),
      ],
      options.maxAnchors,
    );
    const line: LineMeta = {
      lineId: id,
      origin: attribution,
      author: attribution.author,
      anchors,
    };
    if (derived.length > 0) line.derivedFrom = derived;
    if (person) line.notes = pathsOf(occ);
    meta.set(id, line);
    added.push(id);
  }

  const retired: LineMeta[] = [];
  for (const r of removed) {
    const m = prev.get(r.id);
    if (m) retired.push(m);
  }
  return { meta, added, retired };
}

const pathsOf = (occ: readonly Occurrence[]) => [
  ...new Set(occ.map((o) => o.path)),
];

/** Removed lines a new line most likely replaced: same note first, then any note. */
function derive(
  path: string,
  norm: string,
  removed: readonly { id: string; path: string; norm: string }[],
  options: LineageOptions,
): string[] {
  const score = (pool: typeof removed) =>
    pool
      .map((r) => ({ id: r.id, s: similarity(norm, r.norm) }))
      .filter((c) => c.s >= options.derivedThreshold)
      .sort((a, b) => b.s - a.s)
      .slice(0, options.maxDerived)
      .map((c) => c.id);
  const local = score(removed.filter((r) => r.path === path));
  return local.length > 0 ? local : score(removed);
}

function mergeAnchors(list: readonly Anchor[], max: number): Anchor[] {
  const seen = new Set<string>();
  const out: Anchor[] = [];
  for (const a of list) {
    const key = `${a.at}|${a.timeZone}`;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(a);
  }
  return out.sort((a, b) => a.at.localeCompare(b.at)).slice(-max);
}
