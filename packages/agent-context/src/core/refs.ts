/**
 * Reference grammar: how text points at a record.
 *
 * - A full reference is `<domain>:<noun>/<id>`, e.g. `agent:message/0193…`.
 *   The id is letters, digits, `_` and `-`, and any character outside ASCII
 *   but spaces and controls; written as a link target it may also be a path
 *   (`memory:note/notes/trips.md`): segments joined by `/`, with `.` inside
 *   a segment, never `.`/`..` segments or a trailing dot.
 * - A short reference is `<alias>:<suffix>`: the alias stands for a
 *   `<domain>:<noun>` kind (the host configures the table) and the suffix is
 *   the last {@link SHORT_LENGTH} hex digits of the record's UUID. Short
 *   references only resolve within a scope the host chooses (one agent's
 *   records, say) and must be rejected when the suffix is ambiguous there.
 *
 * In Markdown a reference is written as a link target, `[label](ref)`. Bare
 * full references are recognised too; bare short references are not, because
 * `x:0123456789` is too easy to hit by accident. A bare one has an ASCII id:
 * text that is written without spaces would run on into any other. Where a
 * letter of a script that is written with spaces goes on from it (`x/café`),
 * it is a longer id cut short, so none.
 *
 * Pure: no IO, no runtime imports.
 */

/** Hex digits kept in a short reference: 40 random bits of a UUIDv7. */
export const SHORT_LENGTH = 10;

/** Short alias → full kind (`"m"` → `"agent:message"`). */
export type Aliases = Readonly<Record<string, string>>;

export type Ref =
  | { form: "full"; kind: string; id: string; text: string }
  | {
      form: "short";
      kind: string;
      alias: string;
      suffix: string;
      text: string;
    };

const NAME = "[a-z][a-z0-9_-]*";
const CHARS = "(?:[A-Za-z0-9_-]|[^\\u{0}-\\u{7F}\\s\\p{Cc}\\p{Cs}])+";
const SEGMENT = `${CHARS}(?:\\.+${CHARS})*`;
const FULL = new RegExp(
  `^(${NAME}):([a-z][a-z0-9_]*)/(${SEGMENT}(?:/${SEGMENT})*)$`,
  "u",
);
const SHORT = new RegExp(`^(${NAME}):([0-9a-f]{${SHORT_LENGTH}})$`);

/** Parse one reference. Unknown aliases and anything else return null. */
export function parseRef(text: string, aliases: Aliases): Ref | null {
  const full = FULL.exec(text);
  if (full) {
    const [, domain, noun, id] = full as unknown as [
      string,
      string,
      string,
      string,
    ];
    return { form: "full", kind: `${domain}:${noun}`, id, text };
  }
  const short = SHORT.exec(text);
  if (short) {
    const [, alias, suffix] = short as unknown as [string, string, string];
    const kind = aliases[alias];
    if (kind === undefined) return null;
    return { form: "short", kind, alias, suffix, text };
  }
  return null;
}

/** The short suffix of a UUID (or any id): its last hex digits, lowercased, hyphens dropped. */
export function shortSuffix(id: string): string | null {
  const hex = id.replaceAll("-", "").toLowerCase();
  if (!/^[0-9a-f]+$/.test(hex) || hex.length < SHORT_LENGTH) return null;
  return hex.slice(-SHORT_LENGTH);
}

/** Whether a record id is what a short reference names. */
export function matchesShort(id: string, suffix: string): boolean {
  return shortSuffix(id) === suffix;
}

/** Shorten a full reference when its kind has an alias and its id is hex. */
export function shorten(ref: Ref, aliases: Aliases): Ref {
  if (ref.form === "short") return ref;
  const suffix = shortSuffix(ref.id);
  if (suffix === null) return ref;
  for (const [alias, kind] of Object.entries(aliases)) {
    if (kind === ref.kind)
      return { form: "short", kind, alias, suffix, text: `${alias}:${suffix}` };
  }
  return ref;
}

export interface FoundRef {
  ref: Ref;
  /** Link label, or null for a bare reference. */
  label: string | null;
  /** UTF-16 offset of the match in the input. */
  start: number;
  end: number;
}

const LINK = /\[([^\]\n]*)\]\(([^)\s]+)\)/g;
/** More of the same word: letters of the scripts written with spaces, and marks. */
const WORD = "\\w\\p{Script=Latin}\\p{Script=Cyrillic}\\p{Script=Greek}\\p{M}";
const BARE = new RegExp(
  // Not followed by more of a word or a path: bare references are never paths.
  `(?<![\\w/:(-])${NAME}:[a-z][a-z0-9_]*/[A-Za-z0-9][A-Za-z0-9_-]*(?![${WORD}/-]|\\.[${WORD}])`,
  "gu",
);

/** Every reference in a piece of Markdown, in order. Links that are not references are skipped. */
export function extractRefs(text: string, aliases: Aliases): FoundRef[] {
  const out: FoundRef[] = [];
  const covered: Array<[number, number]> = [];
  for (const m of text.matchAll(LINK)) {
    const start = m.index;
    const end = start + m[0].length;
    covered.push([start, end]);
    const ref = parseRef(m[2] as string, aliases);
    if (ref) out.push({ ref, label: m[1] as string, start, end });
  }
  for (const m of text.matchAll(BARE)) {
    const start = m.index;
    if (covered.some(([a, b]) => start >= a && start < b)) continue;
    const ref = parseRef(m[0], aliases);
    if (ref) out.push({ ref, label: null, start, end: start + m[0].length });
  }
  return out.sort((a, b) => a.start - b.start);
}
