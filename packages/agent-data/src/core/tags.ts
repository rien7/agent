/**
 * Tags: names a query depends on and a write invalidates. Matching is by
 * exact name. A write names every level it touches (`reminders`,
 * `reminders/r1`), so a query picks the level it needs.
 *
 * Pure.
 */

/** The subscriptions, in order, with a tag among `changed`. */
export function touched<S extends { readonly tags: readonly string[] }>(
  subscriptions: Iterable<S>,
  changed: Iterable<string>,
): S[] {
  const set = new Set(changed);
  if (set.size === 0) return [];
  const out: S[] = [];
  for (const s of subscriptions)
    if (s.tags.some((t) => set.has(t))) out.push(s);
  return out;
}
