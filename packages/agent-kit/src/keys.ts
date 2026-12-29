/**
 * Keys made of names. A key joins its parts with `/` or `|`, and a part may
 * be anyone's to choose (an agent's id, a member's, a contact's name), so a
 * part goes in as a segment: `keySegment` escapes the separators, and two
 * different lists of parts never make one key.
 *
 * A name without `%`, `/` and `|` is its own segment. So the keys of nearly
 * every store written before names were escaped are the same as now.
 *
 * Pure: no IO.
 */

/** One part of a key. Injective; what it returns has no `/` and no `|`. */
export const keySegment = (name: string): string =>
  name.replace(/[%/|]/g, (c) =>
    c === "%" ? "%25" : c === "/" ? "%2F" : "%7C",
  );

/** The name a segment was made of. */
export const segmentName = (segment: string): string =>
  segment.replace(/%(25|2F|7C)/g, (_, c) =>
    c === "25" ? "%" : c === "2F" ? "/" : "|",
  );

/**
 * Where a name is all the rest of a key, an earlier version wrote it as it
 * is. This is that rest when it differs, and can only have been this name's:
 * no segment has a separator in it. Null: there is none, or (a name with `%`
 * and no separator) it may be the segment of another name.
 */
export const nameBefore = (name: string): string | null =>
  /[/|]/.test(name) ? name : null;
