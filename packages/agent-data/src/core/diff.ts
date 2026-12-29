/**
 * Diffs: what changed between two results of one query.
 *
 * - Lists (`{ items }`, each with an `id`) diff by id: `added` and `changed`
 *   as they are now, in the new order; `removed` as they last were, in the
 *   old order. An item is changed when it is not deeply equal. A new order
 *   alone is no change: hosts order by the items' own fields.
 * - Anything else is a single value, sent whole when it differs.
 *
 * Results are JSON data: a key whose value is `undefined` counts as absent,
 * as it would be on the wire. Dates compare by time.
 *
 * Pure.
 */

import { type Actor, addActors, sameActor } from "./actor.ts";
import type { Item, Items } from "./define.ts";

export interface ItemsDiff<T extends Item = Item> {
  added: T[];
  changed: T[];
  /** As they last were. */
  removed: T[];
  /** Who caused it. */
  by: Actor[];
}

export interface ValueDiff<V = unknown> {
  value: V;
  by: Actor[];
}

export type Diff = ItemsDiff | ValueDiff;

/** Whether a result is a list: an object with only `items`, each with a string `id`. */
export function isItems(result: unknown): result is Items {
  if (!isObject(result) || !Array.isArray(result.items)) return false;
  if (Object.keys(result).some((k) => k !== "items")) return false;
  return result.items.every((i) => isObject(i) && typeof i.id === "string");
}

/** Deep equality of JSON data (see the module comment). */
export function equal(a: unknown, b: unknown): boolean {
  if (Object.is(a, b)) return true;
  if (a instanceof Date || b instanceof Date)
    return (
      a instanceof Date && b instanceof Date && a.getTime() === b.getTime()
    );
  if (Array.isArray(a) || Array.isArray(b)) {
    if (!Array.isArray(a) || !Array.isArray(b) || a.length !== b.length)
      return false;
    return a.every((x, i) => equal(x, b[i]));
  }
  if (!isObject(a) || !isObject(b)) return false;
  const ka = definedKeys(a);
  const kb = definedKeys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => Object.hasOwn(b, k) && equal(a[k], b[k]));
}

/**
 * The difference from `prev` to `next`, or `null` when there is none.
 * Throws when a list has an id twice: its diffs would be wrong.
 */
export function diff(
  prev: unknown,
  next: unknown,
  by: readonly Actor[] = [],
): Diff | null {
  if (!isItems(prev) || !isItems(next))
    return equal(prev, next) ? null : { value: next, by: [...by] };
  const before = byId(prev.items);
  const after = byId(next.items);
  const added: Item[] = [];
  const changed: Item[] = [];
  for (const item of next.items) {
    const old = before.get(item.id);
    if (old === undefined) added.push(item);
    else if (!equal(old, item)) changed.push(item);
  }
  const removed = prev.items.filter((i) => !after.has(i.id));
  if (added.length + changed.length + removed.length === 0) return null;
  return { added, changed, removed, by: [...by] };
}

export type Net = { tell: Diff } | { skip: "unchanged" | "own" };

/**
 * What a watch tells: the difference from the result last delivered
 * (`told`) to the result now, caused by `by` (every actor since). `own` when
 * only `self` caused it: nothing is told, and the caller still keeps `now`
 * as delivered, so the agent's own change is not told later either.
 */
export function net(
  told: unknown,
  now: unknown,
  by: readonly Actor[],
  self?: Actor,
): Net {
  const actors = addActors([], by);
  const d = diff(told, now, actors);
  if (d === null) return { skip: "unchanged" };
  if (self && actors.length > 0 && actors.every((a) => sameActor(a, self)))
    return { skip: "own" };
  return { tell: d };
}

function byId(items: readonly Item[]): Map<string, Item> {
  const map = new Map<string, Item>();
  for (const item of items) {
    if (map.has(item.id)) throw new Error(`duplicate id in a list: ${item.id}`);
    map.set(item.id, item);
  }
  return map;
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function definedKeys(o: Record<string, unknown>): string[] {
  return Object.keys(o).filter((k) => o[k] !== undefined);
}
