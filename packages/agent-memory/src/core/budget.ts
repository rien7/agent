/**
 * Budget: every size limit of the memory derives from one root number.
 *
 * The root is the tokens memory may occupy at the start of a session. The
 * entry note, the catalog and the health findings get shares of it, and the
 * health thresholds use the same numbers, so the limit the agent is told, the
 * limit injection enforces and the limit health warns about cannot drift.
 *
 * Pure: no IO.
 */

import { memoryDefaults } from "../defaults.ts";

export interface BudgetShares {
  entry: number;
  catalog: number;
  findings: number;
}

export const defaultShares: BudgetShares = memoryDefaults.budget.shares;

export interface MemoryBudget {
  root: number;
  /** Tokens for the entry note. */
  entry: number;
  /** Tokens for the catalog. */
  catalog: number;
  /** Tokens for health findings delivered as hints. */
  findings: number;
  /** A single note larger than this is reported (it would not fit a session start either). */
  note: number;
}

export function deriveBudget(
  root: number = memoryDefaults.budget.root,
  shares: BudgetShares = defaultShares,
): MemoryBudget {
  const sum = shares.entry + shares.catalog + shares.findings;
  if (!(root > 0) || !(sum > 0) || sum > 1 + 1e-9)
    throw new RangeError(
      "budget: root must be > 0 and shares sum to at most 1",
    );
  const entry = Math.floor(root * shares.entry);
  return {
    root,
    entry,
    catalog: Math.floor(root * shares.catalog),
    findings: Math.floor(root * shares.findings),
    note: entry,
  };
}
