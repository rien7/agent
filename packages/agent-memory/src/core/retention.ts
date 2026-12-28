/**
 * Which revisions of one document a store may let go. Pure.
 *
 * Age counts from when a revision was replaced, not from when it was
 * written: a note untouched for a year and deleted today can still be read
 * for as long as the days say.
 */

export interface HistoryLimits {
  /** Most revisions kept per document, the newest ones; a deletion is one. */
  versions?: number;
  /** Days a revision is kept after a newer one replaced it. */
  days?: number;
}

const DAY = 24 * 60 * 60_000;

/** Throws on limits that would mean something else than they say. */
export function checkHistoryLimits(limits: HistoryLimits): void {
  const { versions, days } = limits;
  if (versions !== undefined && !(Number.isInteger(versions) && versions >= 1))
    throw new Error(`history versions must be an integer ≥ 1: ${versions}`);
  if (days !== undefined && !(days > 0))
    throw new Error(`history days must be > 0: ${days}`);
}

/**
 * The revisions to keep, of all of one document's, oldest first. One goes
 * when either limit says so; the newest always stays. `savedAt` is when the
 * store recorded a revision (an imported one may tell of an earlier time).
 */
export function retained<T>(
  revisions: readonly T[],
  limits: HistoryLimits,
  now: Date,
  savedAt: (revision: T) => string,
): T[] {
  const { versions = Number.POSITIVE_INFINITY, days } = limits;
  const since =
    days === undefined ? Number.NEGATIVE_INFINITY : now.getTime() - days * DAY;
  return revisions.filter((_, i) => {
    const next = revisions[i + 1];
    if (next === undefined) return true;
    return (
      revisions.length - i <= versions && !(Date.parse(savedAt(next)) < since)
    );
  });
}
