/**
 * Cards: what a reference resolves to. A resolver owns one or more ref kinds
 * (`chat:message`, `memory:note`…) and turns a reference into a card: the
 * record's text within a budget, a cursor when there is more, and the refs
 * it mentions. Resolvers are registered with the engine by kind; a record
 * any note or message points at can be fetched, whichever source showed it.
 *
 * Capabilities by presence: `find` resolves short references (an alias and
 * the last hex digits of the id) within a scope.
 *
 * Every resolver passes `resolverContract` (`/testkit`).
 *
 * Pure: no IO (resolvers do theirs behind this contract).
 */

import type { Ref } from "./refs.ts";
import {
  defaultTokenRates,
  estimateTokens,
  fitLines,
  type TokenRates,
} from "./tokens.ts";

export interface Card {
  /** The full reference. */
  ref: string;
  kind: string;
  title?: string;
  at?: string;
  attrs?: Readonly<Record<string, string>>;
  /** The record's text from `cursor`, within the budget. */
  text: string;
  /** Pass back as `cursor` for the rest; absent when this is the end. */
  more?: string;
  /** References the record mentions. */
  refs?: readonly string[];
}

/** Who is asking: references resolve within one agent's records. */
export interface ResolveScope {
  conversation: string;
}

export interface ResolveOptions {
  scope: ResolveScope;
  /** Tokens of `text` at most. */
  budget: number;
  cursor?: string;
}

export interface Resolver {
  readonly id: string;
  /** Ref kinds it owns: `domain:noun`. */
  readonly kinds: readonly string[];
  /** The card for a full reference of one of its kinds, or null when there is no such record. */
  resolve(
    ref: Ref & { form: "full" },
    options: ResolveOptions,
  ): Promise<Card | null>;
  /** Full ids of its records of `kind` whose id ends in `suffix`, within the scope. */
  find?(kind: string, suffix: string, scope: ResolveScope): Promise<string[]>;
}

/**
 * One page of a text: from `cursor` (a line offset), as many whole lines as
 * fit; a single line longer than the budget is cut by characters and the
 * cursor then points inside it (`line:char`).
 */
export function pageText(
  text: string,
  budget: number,
  cursor?: string,
  rates: TokenRates = defaultTokenRates,
): { text: string; more?: string } {
  const lines = text.split("\n");
  const [l, c] = (cursor ?? "0").split(":").map((n) => Number.parseInt(n, 10));
  const startLine =
    Number.isFinite(l) && (l as number) >= 0 ? (l as number) : 0;
  const startChar = Number.isFinite(c) && (c as number) > 0 ? (c as number) : 0;
  if (startLine >= lines.length) return { text: "" };
  const first = (lines[startLine] as string).slice(startChar);
  const rest = [first, ...lines.slice(startLine + 1)].join("\n");
  const fit = fitLines(rest, budget, rates);
  if (fit.text !== "" || first === "") {
    const used = rest.split("\n").length - fit.omittedLines;
    return fit.complete
      ? { text: fit.text }
      : { text: fit.text, more: String(startLine + used) };
  }
  // The first line alone does not fit: cut it.
  let n = first.length;
  while (n > 1 && estimateTokens(first.slice(0, n), rates) > budget)
    n = Math.floor(n * 0.8);
  const end = startChar + Math.max(1, n);
  return { text: first.slice(0, Math.max(1, n)), more: `${startLine}:${end}` };
}
