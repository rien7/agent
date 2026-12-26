/**
 * What a call looks like where it is reported: secret fields (`secret()` in
 * the schema) and token-shaped strings masked, and a one-line summary.
 *
 * Pure: no IO.
 */

import { toolDefaults } from "./defaults.ts";
import type { Schema } from "./schema.ts";

export const MASK = "•••";

const TOKENISH = [
  /\b(?:sk|pk|rk|ghp|gho|ghs|xox[abpr])[-_][A-Za-z0-9_-]{12,}/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\b[A-Fa-f0-9]{40,}\b/g,
];

export function maskTokens(text: string): string {
  let out = text;
  for (const re of TOKENISH) out = out.replace(re, MASK);
  return out;
}

/** The input with every secret path masked and token-shaped strings hidden. */
// biome-ignore lint/suspicious/noExplicitAny: any schema
export function redact(schema: Schema<any, boolean>, input: unknown): unknown {
  const paths = schema
    .secrets()
    .map((p) => p.split(".").filter((x) => x !== ""));
  const walk = (v: unknown, path: string[]): unknown => {
    if (paths.some((p) => matches(p, path))) return MASK;
    if (typeof v === "string") return maskTokens(v);
    if (Array.isArray(v)) return v.map((x) => walk(x, [...path, "[]"]));
    if (v && typeof v === "object")
      return Object.fromEntries(
        Object.entries(v).map(([k, x]) => [k, walk(x, [...path, k])]),
      );
    return v;
  };
  return walk(input, []);
}

function matches(secret: string[], path: string[]): boolean {
  // `a[]` in a secret path is the segments `a` and `[]`.
  const flat = secret.flatMap((s) =>
    s.endsWith("[]") && s !== "[]" ? [s.slice(0, -2), "[]"] : [s],
  );
  return flat.length === path.length && flat.every((s, i) => s === path[i]);
}

/** One line of at most `max` characters. Default `max`: toolDefaults.summary.max. */
export function summary(
  value: unknown,
  max: number = toolDefaults.summary.max,
): string {
  const text = (
    typeof value === "string" ? value : (JSON.stringify(value) ?? "")
  )
    .replace(/\s+/g, " ")
    .trim();
  return text.length > max ? `${text.slice(0, max - 1)}…` : text;
}
