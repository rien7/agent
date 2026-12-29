/**
 * A set of things in a key-value store, one key each, so writers of
 * different ones do not meet. An earlier version kept such a set in one
 * array: what is left in that is read as well, and goes as its items are
 * removed or written again. Nothing is moved at once, so a process that goes
 * on meanwhile sees no thing twice, and none come back.
 */

import { keySegment } from "./keys.ts";
import { listOf } from "./shape.ts";
import type { KeyValue } from "./types.ts";

export interface Rows<T> {
  /** In no promised order. */
  all(): Promise<T[]>;
  put(item: T): Promise<void>;
  remove(id: string): Promise<void>;
}

export function kvRows<T>(
  kv: KeyValue,
  o: {
    /** The items' keys are `<key>/<id>`; the array was at `<key>`. */
    key: string;
    id(item: T): string;
    is(v: unknown): v is T;
  },
): Rows<T> {
  const at = (id: string) => `${o.key}/${keySegment(id)}`;
  /** Whether there may be an array still. */
  let array = true;
  /** Take one out of it, and the array away with its last. */
  const drop = async (id: string) => {
    if (!array) return;
    const now = await kv.update(o.key, (v) => {
      if (!Array.isArray(v)) return v;
      const left = v.filter((x) => !o.is(x) || o.id(x) !== id);
      return left.some(o.is) ? left : undefined;
    });
    array = now !== undefined;
  };
  return {
    async all() {
      // The array first: an item written again meanwhile is in one of them.
      const old = listOf(await kv.get(o.key), o.is);
      const rows = await kv.list(`${o.key}/`);
      const out = new Map(old.map((x) => [o.id(x), x]));
      for (const { value } of rows)
        if (o.is(value)) out.set(o.id(value), value);
      return [...out.values()];
    },
    async put(item) {
      await kv.put(at(o.id(item)), item);
      await drop(o.id(item));
    },
    async remove(id) {
      await drop(id);
      await kv.put(at(id), undefined);
    },
  };
}
