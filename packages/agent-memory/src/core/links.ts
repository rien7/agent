/**
 * Links: references the agent chose to write into its notes.
 *
 * Writing references is optional; provenance does not depend on it. When a
 * note does point at records, the system reads them for two things: backlinks
 * (which lines cite a record) and extra evidence when an upkeep job checks a
 * line against its sources.
 *
 * Pure: no IO.
 */

import { type Aliases, extractRefs, type Ref } from "@rien7/agent-context/core";
import { type Snapshot, splitLines } from "./lines.ts";

/** A key that is equal for equal references: `kind/id`, or `kind/~suffix` for a short one. */
export function refKey(ref: Ref): string {
  return ref.form === "full"
    ? `${ref.kind}/${ref.id}`
    : `${ref.kind}/~${ref.suffix}`;
}

export interface LineLinks {
  /** Line id → references written on that line, in order, without repeats. */
  byLine: Map<string, Ref[]>;
  /** Reference key → line ids that cite it. */
  backlinks: Map<string, string[]>;
}

export function links(snapshot: Snapshot, aliases: Aliases): LineLinks {
  const byLine = new Map<string, Ref[]>();
  const backlinks = new Map<string, string[]>();
  for (const text of snapshot.values()) {
    for (const line of splitLines(text)) {
      if (line.id === null) continue;
      const found = extractRefs(line.raw, aliases);
      if (found.length === 0) continue;
      const refs = byLine.get(line.id) ?? [];
      for (const { ref } of found) {
        const key = refKey(ref);
        if (refs.some((r) => refKey(r) === key)) continue;
        refs.push(ref);
        const cited = backlinks.get(key) ?? [];
        if (!cited.includes(line.id)) cited.push(line.id);
        backlinks.set(key, cited);
      }
      byLine.set(line.id, refs);
    }
  }
  return { byLine, backlinks };
}
