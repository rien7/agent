/**
 * Catalog: the system-generated table of contents of the notes.
 *
 * The agent no longer maintains links from the entry note to every note:
 * the catalog lists them all (path, title, a sentence, last change), so no note can be
 * orphaned and the entry note's budget goes to content. Files the notes
 * space should not hold are reported as strays.
 *
 * Pure: no IO.
 */

import { memoryDefaults } from "../defaults.ts";
import { type Line, type Snapshot, splitLines } from "./lines.ts";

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
  /** The first sentence of what it says; empty when there is nothing under the title. */
  excerpt: string;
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

/** The line a note's title is taken from. */
const titleLine = (lines: readonly Line[]) =>
  lines.find((l) => l.kind === "heading") ?? lines[0];

const unmarked = (raw: string) =>
  raw
    .trim()
    .replace(/^#{1,6}\s+/, "")
    .replace(/^(?:[-*+]|\d+[.)])\s+/, "")
    .replace(/[*_`~]/g, "")
    .trim();

const clip = (text: string, maxChars: number) => {
  const chars = [...text];
  return chars.length <= maxChars
    ? text
    : `${chars.slice(0, maxChars - 1).join("")}…`;
};

/** First heading, else first content line, stripped of Markdown marks and clipped. */
export function noteTitle(
  path: string,
  text: string,
  maxChars: number = memoryDefaults.noteTitle.maxChars,
): string {
  const lines = splitLines(text).filter((l) => l.id !== null);
  const pick = titleLine(lines);
  const raw = pick ? unmarked(pick.raw) : "";
  const fallback =
    path
      .split("/")
      .pop()
      ?.replace(/\.[^.]+$/, "") ?? path;
  return clip(raw === "" ? fallback : raw, maxChars);
}

/** The first sentence of the first line under the title, stripped of Markdown marks (a link is its label) and clipped. */
export function noteExcerpt(
  text: string,
  maxChars: number = memoryDefaults.catalog.excerptChars,
): string {
  const lines = splitLines(text).filter((l) => l.id !== null);
  const title = titleLine(lines);
  const first = lines.find((l) => l !== title && l.kind === "text");
  if (!first) return "";
  const said = unmarked(
    first.raw
      .trim()
      .replace(/^(?:>\s?)+/, "")
      .replace(/!?\[([^\]]*)\]\([^)]*\)/g, "$1"),
  ).replace(/^\[[ xX]\]\s+/, "");
  const sentence = /^.*?(?:[。！？]|[.!?](?=\s|$))/u.exec(said)?.[0] ?? said;
  return clip(sentence, maxChars);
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
      excerpt: noteExcerpt(text),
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
