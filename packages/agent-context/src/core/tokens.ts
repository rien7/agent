/**
 * Token estimates without a tokenizer.
 *
 * Budgets are in tokens, not bytes or characters: one character of Chinese
 * costs several times what one character of English does, so a byte or
 * character budget is wrong for one of them. The default rates are
 * deliberately conservative; hosts that see real usage should calibrate them
 * (measured tokens ÷ estimate) per model family.
 *
 * Pure: no IO.
 */

import { contextDefaults } from "../defaults.ts";

export interface TokenRates {
  /** Tokens per CJK ideograph, kana or hangul character. */
  cjk: number;
  /** Tokens per other non-space character. */
  other: number;
  /** Tokens per whitespace run. */
  space: number;
}

export const defaultTokenRates: TokenRates = contextDefaults.rates;

const CJK =
  /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;
const SPACE = /\s/u;

export function estimateTokens(
  text: string,
  rates: TokenRates = defaultTokenRates,
): number {
  let total = 0;
  let inSpace = false;
  for (const ch of text) {
    if (SPACE.test(ch)) {
      if (!inSpace) total += rates.space;
      inSpace = true;
      continue;
    }
    inSpace = false;
    total += CJK.test(ch) ? rates.cjk : rates.other;
  }
  return Math.ceil(total);
}

/** Longest prefix of `text`, cut at a line boundary, that fits `budget` tokens. */
export function fitLines(
  text: string,
  budget: number,
  rates: TokenRates = defaultTokenRates,
): { text: string; complete: boolean; omittedLines: number } {
  const lines = text.split("\n");
  let used = 0;
  let kept = 0;
  for (const line of lines) {
    const cost = estimateTokens(line, rates) + (kept > 0 ? rates.space : 0);
    if (used + cost > budget) break;
    used += cost;
    kept++;
  }
  return {
    text: lines.slice(0, kept).join("\n"),
    complete: kept === lines.length,
    omittedLines: lines.length - kept,
  };
}
