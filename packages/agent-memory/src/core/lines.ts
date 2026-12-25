/**
 * Lines: the unit the system tracks inside free-form notes.
 *
 * Notes carry no mandated format. The system only splits a note into lines
 * and gives every line that says something an identity: the hash of its
 * normalised text. Normalising drops what a rewrite tends to change without
 * changing meaning (list markers, heading marks, emphasis, whitespace,
 * punctuation), so a model that rewrites a whole file keeps every unchanged
 * line's identity, and with it the line's provenance.
 *
 * Pure: no IO.
 */

export type LineKind = "blank" | "heading" | "text";

export interface Line {
  /** 0-based line number within the note. */
  index: number;
  raw: string;
  kind: LineKind;
  /** Identity of the line's content; null when the line says nothing (blank, rule, bare punctuation). */
  id: string | null;
  /** Normalised text the id was taken from. */
  norm: string;
}

const LIST = /^(?:[-*+]|\d+[.)])\s+(?:\[[ xX]\]\s+)?/;
const QUOTE = /^(?:>\s?)+/;
const HEADING = /^#{1,6}\s+/;
const EMPHASIS = /[*_~`]/g;
const PUNCT_SPACE = /[\p{P}\p{S}\p{White_Space}]+/gu;

/** The identity text of a line. Empty when the line carries no content. */
export function normalize(raw: string): string {
  let s = raw.normalize("NFKC").trim();
  s = s.replace(QUOTE, "");
  s = s.replace(HEADING, "");
  s = s.replace(LIST, "");
  s = s.replace(EMPHASIS, "");
  return s.replace(PUNCT_SPACE, "").toLowerCase();
}

/**
 * 64-bit FNV-1a over UTF-16 code units, as 16 hex digits. Deterministic in
 * every JS runtime; collisions within one agent's notes are negligible.
 */
export function hash(text: string): string {
  let h1 = 0x811c9dc5;
  let h2 = 0xcbf29ce4;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    h1 = Math.imul(h1 ^ c, 0x01000193) >>> 0;
    h2 = Math.imul(h2 ^ c, 0x01000193) >>> 0;
    h2 = (h2 ^ (h1 >>> 7)) >>> 0;
  }
  return h1.toString(16).padStart(8, "0") + h2.toString(16).padStart(8, "0");
}

export function lineId(raw: string): string | null {
  const norm = normalize(raw);
  return norm === "" ? null : hash(norm);
}

/** Split a note into lines. `\r\n` and `\n` both end a line. */
export function splitLines(text: string): Line[] {
  const raws = text.split(/\r?\n/);
  return raws.map((raw, index) => {
    const trimmed = raw.trim();
    const norm = normalize(raw);
    const kind: LineKind =
      trimmed === "" ? "blank" : HEADING.test(trimmed) ? "heading" : "text";
    return { index, raw, kind, norm, id: norm === "" ? null : hash(norm) };
  });
}

/** A set of notes: path → text. */
export type Snapshot = ReadonlyMap<string, string>;

export interface Occurrence {
  path: string;
  line: Line;
}

/** Every content line of a snapshot, grouped by identity. */
export function occurrences(snapshot: Snapshot): Map<string, Occurrence[]> {
  const out = new Map<string, Occurrence[]>();
  for (const [path, text] of snapshot) {
    for (const line of splitLines(text)) {
      if (line.id === null) continue;
      const list = out.get(line.id);
      if (list) list.push({ path, line });
      else out.set(line.id, [{ path, line }]);
    }
  }
  return out;
}

/**
 * Similarity of two normalised lines: Sørensen–Dice over character bigrams.
 * Character bigrams work for CJK text, which has no word boundaries.
 */
export function similarity(a: string, b: string): number {
  if (a === b) return 1;
  const ca = [...a];
  const cb = [...b];
  if (ca.length < 2 || cb.length < 2) return 0;
  const grams = new Map<string, number>();
  for (let i = 0; i < ca.length - 1; i++) {
    const g = (ca[i] as string) + (ca[i + 1] as string);
    grams.set(g, (grams.get(g) ?? 0) + 1);
  }
  let shared = 0;
  for (let i = 0; i < cb.length - 1; i++) {
    const g = (cb[i] as string) + (cb[i + 1] as string);
    const n = grams.get(g) ?? 0;
    if (n > 0) {
      shared++;
      grams.set(g, n - 1);
    }
  }
  return (2 * shared) / (ca.length - 1 + cb.length - 1);
}
