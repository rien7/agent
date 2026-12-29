/**
 * What a person gives a skill, put into its text: `$ARGUMENTS` is all of it,
 * `$0` (or `$ARGUMENTS[0]`) its first word, `$name` the argument the skill
 * declares under that name. Words are as a shell splits them: quotes keep
 * several together.
 *
 * Pure: no IO.
 */

import type { SkillArgument } from "./skills.ts";

/** As typed after the skill's name, or by the names it declares (from a form, say). */
export type SkillArgs = string | Readonly<Record<string, string>>;

/** The words of a line, quotes taken off. */
export function argWords(line: string): string[] {
  const out: string[] = [];
  let word = "";
  let quote = "";
  let open = false;
  for (let i = 0; i < line.length; i++) {
    const c = line[i] as string;
    if (quote) {
      if (c === quote) quote = "";
      else if (c === "\\" && quote === '"' && /["\\]/.test(line[i + 1] ?? ""))
        word += line[++i];
      else word += c;
    } else if (/["']/.test(c) && !open && line.includes(c, i + 1)) {
      quote = c;
      open = true;
    } else if (/\s/.test(c)) {
      if (open) out.push(word);
      word = "";
      open = false;
    } else {
      word += c;
      open = true;
    }
  }
  if (open) out.push(word);
  return out;
}

const escaped = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/**
 * A skill's text with the arguments in place. A number or name nothing was
 * given for is left as it is written; `\$0` is always the text `$0`. A text
 * with no place for them has them after it. What is put in is not read
 * again: `$0` in an argument stays that.
 */
export function fillSkill(
  body: string,
  args: SkillArgs | undefined,
  declared: readonly SkillArgument[] = [],
): string {
  const given = args ?? "";
  const names = declared.map((a) => a.name);
  const words =
    typeof given === "string"
      ? argWords(given)
      : [...names, ...Object.keys(given).filter((k) => !names.includes(k))].map(
          (n) => (Object.hasOwn(given, n) ? given[n] : undefined),
        );
  const all =
    typeof given === "string"
      ? given.trim()
      : words.filter((w) => w !== undefined).join(" ");
  // The longest first: `$branch-name` is not `$branch`.
  const named = [...names].sort((a, b) => b.length - a.length).map(escaped);
  const place = new RegExp(
    `(\\\\)?\\$(?:ARGUMENTS\\[(\\d+)\\]|(ARGUMENTS)\\b|(\\d+)\\b${
      named.length ? `|(${named.join("|")})(?![\\w-])` : ""
    })`,
    "g",
  );
  let placed = false;
  const text = body.replace(
    place,
    (m: string, esc, at, whole, n, name: unknown) => {
      if (esc) return m.slice(1);
      placed = true;
      if (whole) return all;
      const i =
        typeof name === "string" ? names.indexOf(name) : Number(at ?? n);
      return words[i] ?? m;
    },
  );
  if (placed || !all) return text;
  const list =
    typeof given === "string"
      ? all
      : Object.entries(given)
          .map(([k, v]) => `${k}: ${v}`)
          .join("\n");
  return `${text.trimEnd()}\n\nArguments: ${list.includes("\n") ? `\n${list}` : list}`;
}
