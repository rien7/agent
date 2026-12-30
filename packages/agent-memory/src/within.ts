/**
 * How a view of a space (`narrowSpace`) writes to it. Not exported by the
 * package: a write that says what it can see is the view's to make.
 */

import type { Attribution, LineMeta } from "./core/lineage.ts";
import type { Snapshot } from "./core/lines.ts";
import type {
  ApplyOptions,
  ApplyResult,
  Loaded,
  MemorySpace,
} from "./space.ts";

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
  /** The whole of it, whatever part this is. */
  whole(): Promise<Loaded & { meta: ReadonlyMap<string, LineMeta> }>;
  /** Which notes of that it has. */
  seen: Within;
}

/** Of each space, by the object. */
export const inner = new WeakMap<MemorySpace, Inner>();

/** The notes of a snapshot a write can see. */
export const seenIn = (all: Snapshot, within: Within | undefined): Snapshot =>
  within ? new Map([...all].filter(([key]) => within(key))) : all;
