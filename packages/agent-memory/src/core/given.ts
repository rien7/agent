/**
 * Given: what a session was given of notes it shares with other writers, so
 * that it can be told what they changed since, and only that: not its own
 * writes, and nothing about notes it never read.
 *
 * Pure: no IO.
 */

import { estimateTokens, lineDiff } from "@rien7/agent-context/core";
import { noteExcerpt, noteTitle } from "./catalog.ts";
import type { Snapshot } from "./lines.ts";

/** One space, as far as the session knows it. */
export interface GivenNotes {
  /** Notes it read or wrote whole: the text as it knows it, and the version that was. */
  docs: Record<string, { version: number; text: string }>;
  /** The notes there were when it first named the space, or last listed them. */
  keys: string[];
}

/** It was given the list of notes. */
export const listed = (
  given: GivenNotes | undefined,
  keys: Iterable<string>,
): GivenNotes => ({ docs: given?.docs ?? {}, keys: [...keys] });

/** It read a note, or wrote it whole; null: it deleted it. `keys`: the notes there are now, for the first of a space. */
export function gave(
  given: GivenNotes | undefined,
  key: string,
  doc: { version: number; text: string } | null,
  keys: Iterable<string>,
): GivenNotes {
  const known = new Set(given?.keys ?? keys);
  const docs = { ...given?.docs };
  if (doc) {
    known.add(key);
    docs[key] = doc;
  } else {
    known.delete(key);
    delete docs[key];
  }
  return { docs, keys: [...known] };
}

/**
 * It replaced `from` with `to` in the note as it was at `base`, making
 * `doc`. Where others wrote in between, it knows its own change alone.
 */
export function edited(
  given: GivenNotes | undefined,
  key: string,
  change: { from: string; to: string; all: boolean; base: number },
  doc: { version: number; text: string },
): GivenNotes | undefined {
  const was = given?.docs[key];
  // It never read the note: there is nothing it could be told of a change to.
  if (!given || !was) return given;
  const text = change.all
    ? was.text.split(change.from).join(change.to)
    : was.text.replace(change.from, () => change.to);
  return {
    ...given,
    docs: {
      ...given.docs,
      [key]: was.version === change.base ? doc : { ...was, text },
    },
  };
}

export interface NoteChange {
  key: string;
  kind: "changed" | "added" | "removed";
  /** `added`: its title. */
  title?: string;
  /** `added`: its first sentence under the title (`noteExcerpt`), if it has one. */
  excerpt?: string;
  /** `changed`: lines it has now and had not, and the other way round. */
  now: string[];
  was: string[];
}

/** What the notes have now that the session was not given, by key. */
export function changesSince(
  given: GivenNotes,
  snapshot: Snapshot,
): NoteChange[] {
  const out: NoteChange[] = [];
  const known = new Set(given.keys);
  for (const [key, text] of snapshot) {
    if (known.has(key)) continue;
    const excerpt = noteExcerpt(text);
    out.push({
      key,
      kind: "added",
      title: noteTitle(key, text),
      ...(excerpt ? { excerpt } : {}),
      now: [],
      was: [],
    });
  }
  for (const key of known) {
    const text = snapshot.get(key);
    if (text === undefined) {
      out.push({ key, kind: "removed", now: [], was: [] });
      continue;
    }
    const doc = given.docs[key];
    if (!doc || doc.text === text) continue;
    const { added, removed } = lineDiff(doc.text, text);
    if (added.length + removed.length > 0)
      out.push({ key, kind: "changed", now: added, was: removed });
  }
  return out.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
}

/**
 * The changes as text within `budget` tokens, each line saying which note it
 * is of; a new note is its title and first sentence. One whose lines do not
 * fit is only named, never cut; where the names do not fit either, the rest
 * is counted.
 */
export function changesText(
  changes: readonly NoteChange[],
  budget: number,
): string {
  const named = (c: NoteChange) =>
    c.kind === "added"
      ? `${c.key} is new: ${c.title ?? ""}`
      : c.kind === "removed"
        ? `${c.key} is gone`
        : `${c.key} changed: read it again`;
  const full = (c: NoteChange) =>
    c.kind === "changed"
      ? [
          ...c.was.map((l) => `${c.key} was: ${l.trim()}`),
          ...c.now.map((l) => `${c.key} now: ${l.trim()}`),
        ].join("\n")
      : `${named(c)}${c.excerpt ? ` — ${c.excerpt}` : ""}`;
  const size = (lines: readonly string[]) => estimateTokens(lines.join("\n"));
  const rest = (n: number) => `(${n} more notes changed)`;
  const lines = changes.map(named);
  let shown = lines.length;
  while (
    shown > 0 &&
    size([
      ...lines.slice(0, shown),
      ...(shown < lines.length ? [rest(lines.length - shown)] : []),
    ]) > budget
  )
    shown--;
  const out = lines.slice(0, shown);
  if (shown < lines.length) out.push(rest(lines.length - shown));
  for (const [i, c] of changes.slice(0, shown).entries()) {
    const short = out[i] as string;
    out[i] = full(c);
    if (size(out) > budget) out[i] = short;
  }
  return out.join("\n");
}
