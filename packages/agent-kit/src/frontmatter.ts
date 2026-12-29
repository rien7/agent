/**
 * The frontmatter of a `SKILL.md`, as far as skills need it: which lines
 * belong to which key, so that keys nobody here knows are kept as they were
 * written, and the few forms a value takes (a scalar, a list). Not a YAML
 * parser: a nested value is only ever kept, never read.
 *
 * Pure: no IO.
 */

/** One top-level key with its lines as written; `key` is empty for lines before the first. */
export interface Field {
  key: string;
  lines: string[];
}

const KEY = /^([A-Za-z0-9_-]+):(.*)$/;

export function fieldsOf(frontmatter: string): Field[] {
  const out: Field[] = [];
  for (const line of frontmatter.split(/\r?\n/)) {
    const key = KEY.exec(line)?.[1];
    const last = out.at(-1);
    if (key !== undefined) out.push({ key, lines: [line] });
    else if (last) last.lines.push(line);
    else if (line.trim()) out.push({ key: "", lines: [line] });
  }
  return out;
}

/** The fields as text again, without those of `keys`. */
export function without(frontmatter: string, keys: readonly string[]): string {
  return fieldsOf(frontmatter)
    .filter((f) => !keys.includes(f.key))
    .flatMap((f) => f.lines)
    .join("\n")
    .trimEnd();
}

/** A field's value: a list, a scalar, or null when nothing is given. Of two with one key the last counts. */
export function fieldValue(
  fields: readonly Field[],
  key: string,
): string | string[] | null {
  const f = fields.filter((x) => x.key === key).at(-1);
  if (!f) return null;
  const inline = (KEY.exec(f.lines[0] ?? "")?.[2] ?? "").trim();
  const rest = f.lines
    .slice(1)
    .map((l) => l.trim())
    .filter((l) => l && !l.startsWith("#"));
  if (inline.startsWith("[")) return flowList([inline, ...rest].join(" "));
  const bare = inline.startsWith("#") ? "" : inline;
  if (bare === "" && rest[0]?.startsWith("-"))
    return rest
      .filter((l) => l.startsWith("-"))
      .map((l) => scalar(l.slice(1).trim()))
      .filter(Boolean);
  const text = [/^[>|][+-]?\d?$/.test(bare) ? "" : bare, ...rest]
    .filter(Boolean)
    .join(" ");
  return text ? scalar(text) : null;
}

/** A YAML true, with a comment after it or not. */
export const isTrue = (v: string | string[] | null) =>
  typeof v === "string" && /^(true|yes|on)$/i.test(v);
export const isFalse = (v: string | string[] | null) =>
  typeof v === "string" && /^(false|no|off)$/i.test(v);

/** `text` cut at the characters `at` matches, outside quotes and brackets. */
export function splitOutside(text: string, at: RegExp): string[] {
  const out: string[] = [];
  let part = "";
  let quote = "";
  let depth = 0;
  for (const c of text) {
    if (quote) {
      if (c === quote) quote = "";
    } else if ((c === '"' || c === "'") && !part.trim()) quote = c;
    else if ("([{".includes(c)) depth++;
    else if (")]}".includes(c)) depth = Math.max(0, depth - 1);
    else if (depth === 0 && at.test(c)) {
      out.push(part);
      part = "";
      continue;
    }
    part += c;
  }
  out.push(part);
  return out.map((p) => p.trim()).filter(Boolean);
}

function flowList(text: string): string[] {
  const end = text.lastIndexOf("]");
  return splitOutside(text.slice(1, end < 1 ? undefined : end), /,/)
    .map(scalar)
    .filter(Boolean);
}

/** A scalar without its quotes, or without the comment after it. */
function scalar(v: string): string {
  const q = /^"((?:[^"\\]|\\.)*)"/.exec(v);
  if (q)
    try {
      return JSON.parse(q[0]) as string;
    } catch {
      return q[1] ?? "";
    }
  const s = /^'((?:[^']|'')*)'/.exec(v);
  if (s) return (s[1] ?? "").replace(/''/g, "'");
  return v.replace(/\s+#.*$/, "").trim();
}

const POLICY = /^policy:\s*(.*)$/;
const IMPLICIT = /\ballow_implicit_invocation\s*:\s*([A-Za-z]+)/;

/** `agents/openai.yaml`: the lines of its `policy`, or null. */
function policyIn(lines: readonly string[]): { at: number; to: number } | null {
  const at = lines.findIndex((l) => POLICY.test(l));
  if (at < 0) return null;
  let to = at + 1;
  while (to < lines.length && /^(\s|$|#)/.test(lines[to] as string)) to++;
  return { at, to };
}

/** Whether `agents/openai.yaml` keeps the skill from being used unless it is asked for by name. */
export function onlyByName(yaml: string): boolean {
  const lines = yaml.split(/\r?\n/);
  const p = policyIn(lines);
  if (!p) return false;
  const said = lines
    .slice(p.at, p.to)
    .filter((l) => !l.trim().startsWith("#"))
    .map((l) => IMPLICIT.exec(l)?.[1])
    .find((x) => x !== undefined);
  return isFalse(said ?? null);
}

/** `agents/openai.yaml` saying so, the rest of it as it was. */
export function sayOnlyByName(yaml = ""): string {
  if (onlyByName(yaml)) return yaml;
  const no = "allow_implicit_invocation: false";
  const lines = yaml.split(/\r?\n/);
  const p = policyIn(lines);
  if (!p)
    return `${yaml.trimEnd()}${yaml.trim() ? "\n" : ""}policy:\n  ${no}\n`;
  const had = lines.findIndex(
    (l, i) =>
      i >= p.at && i < p.to && !l.trim().startsWith("#") && IMPLICIT.test(l),
  );
  const head = lines[p.at] as string;
  if (had >= 0) lines[had] = (lines[had] as string).replace(IMPLICIT, no);
  else if (/^policy:\s*\{\s*\}/.test(head)) lines[p.at] = `policy: { ${no} }`;
  else if (/^policy:\s*\{/.test(head))
    lines[p.at] = head.replace("{", `{ ${no},`);
  else {
    const next = lines.slice(p.at + 1, p.to).find((l) => l.trim());
    lines.splice(p.at + 1, 0, `${/^\s+/.exec(next ?? "")?.[0] ?? "  "}${no}`);
  }
  return lines.join("\n");
}
