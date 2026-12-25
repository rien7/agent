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
 * - `owner_lines`: an unattended job changed lines the owner wrote. In a
 *   turn the owner is present and may ask for exactly that, so turns pass.
 * - `extension` / `quota`: files the notes space does not hold.
 *
 * Pure: no IO.
 */

import type { LineMeta } from "./lineage.ts";
import { occurrences, type Snapshot, similarity } from "./lines.ts";

export interface GuardPolicy {
  /** Share of content characters one write may remove (0.3 = 30%). */
  massDeleteRatio: number;
  /** Below this many content characters the ratio is not applied (a near-empty memory). */
  massDeleteMinChars: number;
  /** File extensions the notes space holds, with the dot. */
  extensions: readonly string[];
  maxFiles: number;
  /** UTF-8 bytes per file. */
  maxFileBytes: number;
  /** A removed line this similar to an added line counts as edited, not deleted. */
  editedThreshold: number;
}

export const defaultGuardPolicy: GuardPolicy = {
  massDeleteRatio: 0.3,
  massDeleteMinChars: 400,
  extensions: [".md"],
  maxFiles: 200,
  maxFileBytes: 64 * 1024,
  editedThreshold: 0.5,
};

export type Violation =
  | {
      kind: "mass_delete";
      removedChars: number;
      totalChars: number;
      ratio: number;
    }
  | { kind: "owner_lines"; lineIds: string[] }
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
  /** Metadata describing `before`; only consulted for authorship. */
  meta: ReadonlyMap<string, LineMeta>;
  policy?: GuardPolicy;
}

const encoder = new TextEncoder();

export function guard({
  before,
  after,
  mode,
  meta,
  policy = defaultGuardPolicy,
}: GuardInput): GuardResult {
  const violations: Violation[] = [];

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
  const addedNorms: string[] = [];
  for (const [id, occ] of afterOcc)
    if (!beforeOcc.has(id) && occ[0]) addedNorms.push(occ[0].line.norm);
  let total = 0;
  let removed = 0;
  const ownerGone: string[] = [];
  for (const [id, occ] of beforeOcc) {
    const chars = occ.reduce((n, o) => n + [...o.line.raw.trim()].length, 0);
    total += chars;
    if (afterOcc.has(id)) continue;
    if (meta.get(id)?.author === "owner") ownerGone.push(id);
    const norm = occ[0]?.line.norm ?? "";
    if (!addedNorms.some((a) => similarity(norm, a) >= policy.editedThreshold))
      removed += chars;
  }
  if (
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
  if (mode === "job" && ownerGone.length > 0)
    violations.push({ kind: "owner_lines", lineIds: ownerGone.sort() });

  return violations.length === 0 ? { ok: true } : { ok: false, violations };
}
