/**
 * What a call looks like where it is reported: secret fields (`secret()` in
 * the schema) and token-shaped strings masked, and a one-line summary. And
 * the shape of an error: its text without what differs from one time to the
 * next.
 *
 * Pure: no IO.
 */

import { toolDefaults } from "./defaults.ts";
import type { Schema } from "./schema.ts";

export const MASK = "•••";

const TOKENISH = [
  /\b(?:sk|pk|rk|gh[opsur]|github_pat|glpat|xox[abeprs]|xapp)[-_][A-Za-z0-9_-]{12,}/g,
  /\bnpm_[A-Za-z0-9]{30,}/g,
  // AWS and Google keys.
  /\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g,
  /\bAIza[A-Za-z0-9_-]{30,}/g,
  // A Telegram bot's, also in its API's URLs (`/bot<token>/`).
  /(?<!\d)\d{6,12}:[A-Za-z0-9_-]{30,}/g,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]{12,}/gi,
  /(?<=\bAuthorization["']?\s*[:=]\s*["']?)(?:Basic|Token)\s+[^\s"']+/gi,
  // The password of a URL.
  /(?<=\b[a-z][a-z0-9+.-]*:\/\/[^\s/:@]*:)[^\s/@]+(?=@)/gi,
  /\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g,
  /\b[A-Fa-f0-9]{40,}\b/g,
];

export function maskTokens(text: string): string {
  let out = text;
  for (const re of TOKENISH) out = out.replace(re, MASK);
  return out;
}

/** Every string in a JSON value through `mask`. Keys stay as they are. */
export function maskDeep<T>(
  value: T,
  mask: (text: string) => string = maskTokens,
): T {
  const walk = (v: unknown): unknown =>
    typeof v === "string"
      ? mask(v)
      : Array.isArray(v)
        ? v.map(walk)
        : v && typeof v === "object"
          ? Object.fromEntries(Object.entries(v).map(([k, x]) => [k, walk(x)]))
          : v;
  return walk(value) as T;
}

/**
 * An error's text without what differs each time it happens (ids, numbers,
 * paths, addresses, quoted names), so two of the same error have the same
 * shape. The first line, token-masked, at most
 * `toolDefaults.errorShape.max` characters. A status code stays: 401 is
 * another error than 503.
 */
export function errorShape(text: string): string {
  const line = maskTokens(text).trim().split(/\r?\n/, 1)[0] ?? "";
  return line
    .slice(0, 2000)
    .replaceAll(MASK, "<secret>")
    .replace(/"[^"]*"|`[^`]*`|(?<!\w)'[^']*'(?!\w)/g, "<text>")
    .replace(/\b[a-z][a-z0-9+.-]*:\/\/[^\s)>\]]+/gi, "<url>")
    .replace(
      /(?<![\w<])(?:~|\.{1,2}|[A-Za-z]:)?(?:[\\/][\w.@+-]+)+[\\/]?/g,
      "<path>",
    )
    .replace(
      /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi,
      "<id>",
    )
    .replace(/\b(?=[\w-]*\d)(?=[\w-]*[A-Za-z])[\w-]{8,}\b/g, "<id>")
    .replace(
      /(?<!\b(?:HTTP|status|status code|code)[ :=/]{0,2})(?<![\w.])\d+(?:[.:,]\d+)*/gi,
      "<n>",
    )
    .replace(/\s+/g, " ")
    .slice(0, toolDefaults.errorShape.max);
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
