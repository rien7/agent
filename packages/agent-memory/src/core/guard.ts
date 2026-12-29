/**
 * Guard: whether a set of note changes may be pushed to the authoritative copy.
 *
 * The agent edits notes freely; the guard is the code-level backstop for the
 * mistakes free editing allows. It never edits anything. A failed guard holds
 * the push and reports why; the caller decides what to surface.
 *
 * - `mass_delete`: one write removes too large a share of the notes' content.
 *   Measured on content lines: moving text between notes does not count, and
 *   neither does a line replaced by a similar one (an edit, not a deletion).
 *   Notes the policy names (`massDeleteExempt`) are left out of it on both
 *   sides: they may be written over whole, they make no room for deletions in
 *   the others, and a line moved into one has left the notes that count.
 *   A person's own write (`by: "owner"`) is not measured: the limit is there
 *   for what goes wrong when nobody looks.
 * - `owner_lines`: a write that is not a person's own (`by`: a turn's, a job's
 *   or the system's) changed a line a person wrote, or took it out of the note
 *   they wrote it in. Only their own may,
 *   so an agent that wants one changed has to ask. What counts is who wrote
 *   the line, not where it is. Its place in the note, its list marker and
 *   its indentation may change; every other character stays. In notes the
 *   policy names (`ownerLinesExempt`) any write may change them, and a
 *   copy there does not stand for the line in a note that keeps it.
 * - `extension` / `quota`: files the notes space does not hold.
 *
 * Pure: no IO.
 */

import { memoryDefaults } from "../defaults.ts";
import { type Attribution, type LineMeta, ownersLine } from "./lineage.ts";
import { occurrences, type Snapshot, similarity } from "./lines.ts";

export interface GuardPolicy {
  /** Share of content characters one write may remove (0.3 = 30%). A person's own write (`by: "owner"`) may remove any. */
  massDeleteRatio: number;
  /** Below this many content characters the ratio is not applied (a near-empty memory). */
  massDeleteMinChars: number;
  /**
   * Keys of notes a write may replace or delete whole (a status page, say).
   * Only `mass_delete` leaves them out: a person's lines stay in them too,
   * unless `ownerLinesExempt` names them as well. Default: none.
   */
  massDeleteExempt?: readonly string[];
  /**
   * Keys of notes in which a person's lines are not kept from other writers:
   * a note everyone writes. Only `owner_lines` leaves them out. Default: none.
   */
  ownerLinesExempt?: readonly string[];
  /** File extensions the notes space holds, with the dot. */
  extensions: readonly string[];
  maxFiles: number;
  /** UTF-8 bytes per file. */
  maxFileBytes: number;
  /** A removed line this similar to an added line counts as edited, not deleted. */
  editedThreshold: number;
}

export const defaultGuardPolicy: GuardPolicy = memoryDefaults.guard;

export type Violation =
  | {
      kind: "mass_delete";
      removedChars: number;
      totalChars: number;
      ratio: number;
    }
  | {
      kind: "owner_lines";
      lineIds: string[];
      /** The lines as they were written, and the notes that have to keep them. */
      lines: { lineId: string; path: string; text: string }[];
    }
  | { kind: "extension"; paths: string[] }
  | {
      kind: "quota";
      files: number;
      maxFiles: number;
      oversized: { path: string; bytes: number }[];
    };

export type GuardResult = { ok: true } | { ok: false; violations: Violation[] };

export interface GuardInput {
  before: Snapshot;
  after: Snapshot;
  mode: "turn" | "job";
  /** What performs the write (`Attribution.kind`): a person's own (`owner`) may change their lines, and remove as much as they like. Default: `mode`. */
  by?: Attribution["kind"];
  /** Metadata describing `before`; only consulted for authorship. */
  meta: ReadonlyMap<string, LineMeta>;
  policy?: GuardPolicy;
}

const encoder = new TextEncoder();

export function guard({
  before,
  after,
  mode,
  by = mode,
  meta,
  policy = defaultGuardPolicy,
}: GuardInput): GuardResult {
  const violations: Violation[] = [];
  const persons = mode !== "job" && by === "owner";

  const badExt = [...after.keys()]
    .filter((p) => !before.has(p) || before.get(p) !== after.get(p))
    .filter((p) => !policy.extensions.some((e) => p.toLowerCase().endsWith(e)));
  if (badExt.length > 0)
    violations.push({ kind: "extension", paths: badExt.sort() });

  const oversized: { path: string; bytes: number }[] = [];
  for (const [path, text] of after) {
    if (before.get(path) === text) continue;
    const bytes = encoder.encode(text).length;
    if (bytes > policy.maxFileBytes) oversized.push({ path, bytes });
  }
  const grew = after.size > before.size;
  if (oversized.length > 0 || (grew && after.size > policy.maxFiles)) {
    violations.push({
      kind: "quota",
      files: after.size,
      maxFiles: policy.maxFiles,
      oversized,
    });
  }

  const beforeOcc = occurrences(before);
  const afterOcc = occurrences(after);
  const exempt = policy.massDeleteExempt ?? [];
  const counted = (all: Snapshot, occ: Occurrences) =>
    exempt.some((k) => all.has(k))
      ? occurrences(new Map([...all].filter(([k]) => !exempt.includes(k))))
      : occ;
  const had = counted(before, beforeOcc);
  const has = counted(after, afterOcc);
  const addedNorms: string[] = [];
  for (const [id, occ] of has)
    if (!had.has(id) && occ[0]) addedNorms.push(occ[0].line.norm);
  let total = 0;
  let removed = 0;
  for (const [id, occ] of had) {
    const chars = occ.reduce((n, o) => n + [...o.line.raw.trim()].length, 0);
    total += chars;
    if (has.has(id)) continue;
    const norm = occ[0]?.line.norm ?? "";
    if (!addedNorms.some((a) => similarity(norm, a) >= policy.editedThreshold))
      removed += chars;
  }
  if (
    !persons &&
    total >= policy.massDeleteMinChars &&
    removed / total > policy.massDeleteRatio
  ) {
    violations.push({
      kind: "mass_delete",
      removedChars: removed,
      totalChars: total,
      ratio: removed / total,
    });
  }
  if (!persons) {
    const lines = ownersChanged(
      beforeOcc,
      afterOcc,
      meta,
      policy.ownerLinesExempt ?? [],
    );
    if (lines.length > 0)
      violations.push({
        kind: "owner_lines",
        lineIds: [...new Set(lines.map((l) => l.lineId))].sort(),
        lines,
      });
  }

  return violations.length === 0 ? { ok: true } : { ok: false, violations };
}

/** A line as a person wrote it, but for its list marker and indentation. */
const asWritten = (raw: string) =>
  raw.trim().replace(/^(?:[-*+]|\d+[.)])\s+/, "");

type Occurrences = ReturnType<typeof occurrences>;

/** The people's lines that `after` does not have as they were, in the notes they wrote them in (anywhere, where those are not known). */
function ownersChanged(
  before: Occurrences,
  after: Occurrences,
  meta: ReadonlyMap<string, LineMeta>,
  exempt: readonly string[],
) {
  const out: { lineId: string; path: string; text: string }[] = [];
  for (const [lineId, occ] of before) {
    const m = meta.get(lineId);
    if (!m || !ownersLine(m)) continue;
    const now = (after.get(lineId) ?? []).filter(
      (o) => !exempt.includes(o.path),
    );
    const told = new Set<string>();
    for (const o of occ) {
      if (exempt.includes(o.path)) continue;
      if (m.notes && !m.notes.includes(o.path)) continue;
      const text = asWritten(o.line.raw);
      const stays = now.some(
        (n) =>
          (!m.notes || n.path === o.path) && asWritten(n.line.raw) === text,
      );
      const key = `${o.path}\n${text}`;
      if (stays || told.has(key)) continue;
      told.add(key);
      out.push({ lineId, path: o.path, text: o.line.raw.trim() });
    }
  }
  return out;
}

/** What was wrong with a write, for whoever made it. */
export function violationText(v: Violation): string {
  switch (v.kind) {
    case "mass_delete":
      return `it removes ${Math.round(v.ratio * 100)}% of the notes' content in one write`;
    case "owner_lines": {
      const { shownLines: most, shownChars: chars } = memoryDefaults.violation;
      const shown = v.lines.slice(0, most).map((l) => {
        const text = [...l.text];
        return `${l.path}: "${text.length > chars ? `${text.slice(0, chars - 1).join("")}…` : l.text}"`;
      });
      const more = v.lines.length - shown.length;
      return `it changes or removes lines a person wrote (${shown.join("; ")}${more > 0 ? `; ${more} more` : ""}). Only a person may: keep them as they are, or ask`;
    }
    case "extension":
      return `the notes do not hold such files: ${v.paths.join(", ")}`;
    case "quota":
      return v.oversized.length > 0
        ? `too large: ${v.oversized.map((o) => `${o.path} (${o.bytes} bytes)`).join(", ")}`
        : `it makes ${v.files} files, over ${v.maxFiles}`;
  }
}
