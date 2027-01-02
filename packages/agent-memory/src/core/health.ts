/**
 * Health: what is wrong with the notes right now, as data.
 *
 * Findings are recomputed from a snapshot whenever needed and never stored.
 * Every finding has a stable `key` so a hint can be suppressed while it is
 * unchanged (cooldown), and a `weight` so the most useful ones go first when
 * the findings budget is short.
 *
 * Pure: no IO.
 */

import { estimateTokens, type TokenRates } from "@rien7/agent-context/core";
import { memoryDefaults } from "../defaults.ts";
import type { MemoryBudget } from "./budget.ts";
import {
  catalog,
  defaultLayout,
  type FileStat,
  type Layout,
} from "./catalog.ts";
import type { LineMeta } from "./lineage.ts";
import { type Occurrence, occurrences, type Snapshot } from "./lines.ts";

export type Finding =
  | {
      kind: "entry_over_budget";
      key: string;
      weight: number;
      tokens: number;
      budget: number;
    }
  | {
      kind: "note_too_large";
      key: string;
      weight: number;
      path: string;
      tokens: number;
      budget: number;
    }
  | { kind: "stray_file"; key: string; weight: number; path: string }
  | {
      kind: "unsourced";
      key: string;
      weight: number;
      lineId: string;
      path: string;
    }
  | { kind: "stale"; key: string; weight: number; path: string; days: number };

export interface HealthPolicy {
  /** A note neither changed nor confirmed for this many days is stale. */
  staleDays: number;
  /** The same for single notes, by path, in place of `staleDays`; `Infinity`: never stale. */
  staleDaysOf?: Readonly<Record<string, number>>;
}

export const defaultHealthPolicy: HealthPolicy = memoryDefaults.health;

export interface HealthInput {
  snapshot: Snapshot;
  stats: readonly FileStat[];
  meta: ReadonlyMap<string, LineMeta>;
  budget: MemoryBudget;
  now: Date;
  layout?: Layout;
  policy?: HealthPolicy;
  rates?: TokenRates;
}

const DAY = 86_400_000;

const staleDaysOf = (policy: HealthPolicy, path: string) => {
  const own = policy.staleDaysOf;
  return own && Object.hasOwn(own, path)
    ? (own[path] as number)
    : policy.staleDays;
};

export function assess(input: HealthInput): Finding[] {
  const layout = input.layout ?? defaultLayout;
  const policy = input.policy ?? defaultHealthPolicy;
  const out: Finding[] = [];

  const entryText = input.snapshot.get(layout.entry);
  if (entryText !== undefined) {
    const tokens = estimateTokens(entryText, input.rates);
    if (tokens > input.budget.entry) {
      out.push({
        kind: "entry_over_budget",
        key: "entry_over_budget",
        weight: 100,
        tokens,
        budget: input.budget.entry,
      });
    }
  }

  const cat = catalog(input.snapshot, input.stats, layout);
  for (const path of cat.strays)
    out.push({
      kind: "stray_file",
      key: `stray_file:${path}`,
      weight: 60,
      path,
    });

  const occ = occurrences(input.snapshot);
  const linesByPath = new Map<string, string[]>();
  for (const [id, list] of occ) {
    for (const o of list) {
      const ids = linesByPath.get(o.path) ?? [];
      ids.push(id);
      linesByPath.set(o.path, ids);
    }
  }

  for (const entry of cat.entries) {
    const tokens = estimateTokens(
      input.snapshot.get(entry.path) ?? "",
      input.rates,
    );
    if (tokens > input.budget.note) {
      out.push({
        kind: "note_too_large",
        key: `note_too_large:${entry.path}`,
        weight: 70,
        path: entry.path,
        tokens,
        budget: input.budget.note,
      });
    }
    const modified = Date.parse(entry.modifiedAt);
    const confirmed = (linesByPath.get(entry.path) ?? [])
      .map((id) => Date.parse(input.meta.get(id)?.confirmedAt ?? ""))
      .filter((t) => Number.isFinite(t));
    const fresh = Math.max(
      Number.isFinite(modified) ? modified : 0,
      ...confirmed,
    );
    if (fresh > 0) {
      const days = Math.floor((input.now.getTime() - fresh) / DAY);
      if (days >= staleDaysOf(policy, entry.path))
        out.push({
          kind: "stale",
          key: `stale:${entry.path}`,
          weight: 20,
          path: entry.path,
          days,
        });
    }
  }

  for (const [id, list] of occ) {
    if (input.meta.get(id)?.verdict !== "unsourced") continue;
    const path = (list[0] as Occurrence).path;
    out.push({
      kind: "unsourced",
      key: `unsourced:${id}`,
      weight: 30,
      lineId: id,
      path,
    });
  }

  return out.sort((a, b) => b.weight - a.weight || a.key.localeCompare(b.key));
}

/** One line for a finding, for a hint to the agent. */
export function findingText(f: Finding): string {
  switch (f.kind) {
    case "entry_over_budget":
      return `The entry note is ${f.tokens} tokens, over its ${f.budget}: move detail into notes.`;
    case "note_too_large":
      return `${f.path} is ${f.tokens} tokens, over ${f.budget}: split or shorten it.`;
    case "stray_file":
      return `${f.path} is outside the layout: move it under notes/ or remove it.`;
    case "unsourced":
      return `A line in ${f.path} has no source: confirm it or remove it.`;
    case "stale":
      return `${f.path} has not changed or been confirmed for ${f.days} days: check it is still true.`;
  }
}
