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
  /** The part's notes each line is in. */
  const stands = new Map<string, string[]>();
  for (const [key, text] of snapshot)
    if (seen(key))
      for (const { id } of splitLines(text))
        if (id !== null) stands.set(id, [...(stands.get(id) ?? []), key]);

  const out = new Map<string, LineMeta>();
  for (const [id, keys] of stands) {
    const m = all.get(id);
    if (!m) continue;
    const put = m.put?.find((p) => keys.includes(p.note));
    const by = put && (put.by ?? m.origin);
    // Where a person wrote it. From before that was kept: in all notes nobody
    // is known to have put it in since. The notes outside are not asked, or a
    // refusal would tell of them.
    const wrote = m.notes
      ? m.notes.filter(seen)
      : ownersLine(m)
        ? keys.filter((key) => !m.put?.some((p) => p.note === key))
        : undefined;
    const theirs = wrote !== undefined && wrote.length > 0;
    const nobody = (author: "owner" | "system"): Attribution => ({
      kind: author,
      id: "unattributed",
      author,
      at: writtenAt(keys[0] as string),
    });
    const origin = theirs
      ? by && byPerson(by)
        ? by
        : nobody("owner")
      : (by ?? nobody("system"));
    out.set(id, {
      lineId: id,
      origin,
      author: origin.author,
      anchors: [...(origin.anchors ?? [])],
      ...(wrote && byPerson(origin) ? { notes: wrote } : {}),
    });
  }
  return out;
}
