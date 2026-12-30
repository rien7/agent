/**
 * Who wrote the lines of a part of the notes (`narrowSpace`), told by what
 * happened in the part alone.
 *
 * Metadata is one set for the whole space, and a line has one entry in it
 * wherever it stands. So of each line the part has who put it in one of the
 * part's notes (`LineMeta.put`), and nothing else: not who wrote it first in a
 * note outside, not what it was derived from (that may have stood outside),
 * nor what upkeep, which sees all, found of it.
 *
 * Pure: no IO.
 */

import {
  type Attribution,
  byPerson,
  type LineMeta,
  ownersLine,
} from "./lineage.ts";
import { type Snapshot, splitLines } from "./lines.ts";

export function metaOfPart(
  all: ReadonlyMap<string, LineMeta>,
  /** Of the whole space. */
  snapshot: Snapshot,
  seen: (key: string) => boolean,
  /** When a note was last written: the time of a line nobody is known to have put there. */
  writtenAt: (key: string) => string,
): Map<string, LineMeta> {
  const outside = new Set<string>();
  for (const [key, text] of snapshot)
    if (!seen(key))
      for (const { id } of splitLines(text)) if (id !== null) outside.add(id);

  const out = new Map<string, LineMeta>();
  for (const [key, text] of snapshot) {
    if (!seen(key)) continue;
    for (const { id } of splitLines(text)) {
      const m = id === null || out.has(id) ? undefined : all.get(id);
      if (!m) continue;
      const put = m.put?.find((p) => seen(p.note));
      const by = put && (put.by ?? m.origin);
      const wrote = m.notes?.filter(seen);
      // A person's in the part. From before it was kept where they wrote it:
      // unless it stands outside too, and may be theirs there.
      const theirs = wrote
        ? wrote.length > 0
        : ownersLine(m) && !m.put && !outside.has(m.lineId);
      const nobody = (author: "owner" | "system"): Attribution => ({
        kind: author,
        id: "unattributed",
        author,
        at: writtenAt(key),
      });
      const origin = theirs
        ? by && byPerson(by)
          ? by
          : nobody("owner")
        : (by ?? nobody("system"));
      out.set(m.lineId, {
        lineId: m.lineId,
        origin,
        author: origin.author,
        anchors: [...(origin.anchors ?? [])],
        ...(wrote && byPerson(origin) ? { notes: wrote } : {}),
      });
    }
  }
  return out;
}
