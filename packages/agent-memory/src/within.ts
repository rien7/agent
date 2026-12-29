/**
 * How a view of a space (`narrowSpace`) writes to it. Not exported by the
 * package: a write that says what it can see is the view's to make.
 */

import type { Attribution } from "./core/lineage.ts";
import type { Snapshot } from "./core/lines.ts";
import type { ApplyOptions, ApplyResult, MemorySpace } from "./space.ts";

/** What a write may know of: for the others there is only that they stay. */
export type Within = (key: string) => boolean;

export interface Inner {
  apply(
    changes: ReadonlyMap<string, string | null>,
    attribution: Attribution,
    options: ApplyOptions,
    within: Within,
  ): Promise<ApplyResult>;
  clock: () => Date;
}

/** Of each space, by the object. */
export const inner = new WeakMap<MemorySpace, Inner>();

/** The notes of a snapshot a write can see. */
export const seenIn = (all: Snapshot, within: Within | undefined): Snapshot =>
  within ? new Map([...all].filter(([key]) => within(key))) : all;
