/**
 * Catalog: the system-generated table of contents of the notes.
 *
 * The agent no longer maintains links from the entry note to every note:
 * the catalog lists them all (path, title, last change), so no note can be
 * orphaned and the entry note's budget goes to content. Files the notes
 * space should not hold are reported as strays.
 *
 * Pure: no IO.
 */

import { memoryDefaults } from "../defaults.ts";
import { type Snapshot, splitLines } from "./lines.ts";

export interface Layout {
  /** The entry note every fresh session reads. Default: memoryDefaults.layout.entry. */
  entry: string;
  /** Directory of notes, with trailing slash. Default: memoryDefaults.layout.notesDir. */
  notesDir: string;
  /** Note file extension, with the dot. Default: memoryDefaults.layout.extension. */
  extension: string;
}

export const defaultLayout: Layout = memoryDefaults.layout;

export interface FileStat {
  path: string;
  /** ISO time of the last change to the file. */
  modifiedAt: string;
}

export interface CatalogEntry {
  path: string;
  title: string;
  modifiedAt: string;
  chars: number;
}

export interface Catalog {
  /** Notes, newest change first. */
  entries: CatalogEntry[];
  /** Files in the space that are neither the entry note nor a note. */
  strays: string[];
}

export function isNote(path: string, layout: Layout = defaultLayout): boolean {
  return (
    path.startsWith(layout.notesDir) &&
    path.toLowerCase().endsWith(layout.extension) &&
    !path.includes("/../")
  );
}

/** First heading, else first content line, stripped of Markdown marks and clipped. */
export function noteTitle(
  path: string,
  text: string,
  maxChars: number = memoryDefaults.noteTitle.maxChars,
): string {
  const lines = splitLines(text).filter((l) => l.id !== null);
  const pick = lines.find((l) => l.kind === "heading") ?? lines[0];
  const raw = pick
    ? pick.raw
        .trim()
        .replace(/^#{1,6}\s+/, "")
        .replace(/^(?:[-*+]|\d+[.)])\s+/, "")
        .replace(/[*_`~]/g, "")
        .trim()
    : "";
  const fallback =
    path
      .split("/")
      .pop()
      ?.replace(/\.[^.]+$/, "") ?? path;
  const title = raw === "" ? fallback : raw;
  const chars = [...title];
  return chars.length <= maxChars
    ? title
    : `${chars.slice(0, maxChars - 1).join("")}…`;
}

export function catalog(
  snapshot: Snapshot,
  stats: readonly FileStat[],
  layout: Layout = defaultLayout,
  titleChars: number = memoryDefaults.catalog.titleChars,
): Catalog {
  const modified = new Map(stats.map((s) => [s.path, s.modifiedAt]));
  const entries: CatalogEntry[] = [];
  const strays: string[] = [];
  for (const [path, text] of snapshot) {
    if (path === layout.entry) continue;
    if (!isNote(path, layout)) {
      strays.push(path);
      continue;
    }
    entries.push({
      path,
      title: noteTitle(path, text, titleChars),
      modifiedAt: modified.get(path) ?? "",
      chars: [...text].length,
    });
  }
  entries.sort(
    (a, b) =>
      b.modifiedAt.localeCompare(a.modifiedAt) || a.path.localeCompare(b.path),
  );
  return { entries, strays: strays.sort() };
}
