/**
 * What comes back from a store was written by some version of this code, or
 * by a hand: the least that is looked at before it is used. A part that is
 * not what it should be is left out, as if it had not been kept.
 *
 * Pure: no IO.
 */

export const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

export const isString = (v: unknown): v is string => typeof v === "string";

export const isCount = (v: unknown): v is number =>
  typeof v === "number" && Number.isFinite(v);

/** The items of a stored array that are what they should be. */
export const listOf = <T>(v: unknown, is: (x: unknown) => x is T): T[] =>
  Array.isArray(v) ? v.filter(is) : [];

/**
 * The entries of a stored dictionary that are what they should be, on no
 * prototype: `__proto__` and `constructor` are keys like any other, in it and
 * when more are added.
 */
export function dictOf<T>(
  v: unknown,
  is: (x: unknown) => x is T,
): Record<string, T> {
  const out: Record<string, T> = Object.create(null);
  if (isObject(v))
    for (const [k, x] of Object.entries(v)) if (is(x)) out[k] = x;
  return out;
}
