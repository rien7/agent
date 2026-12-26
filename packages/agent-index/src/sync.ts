/**
 * Keeping an index in step with an authoritative corpus.
 *
 * A corpus lists its documents with versions and loads the ones asked for.
 * `syncIndex` compares those versions with what the index holds and upserts
 * or removes only the difference, so it is cheap to run after every write
 * and safe to run at startup. Dropping the index and syncing again rebuilds it.
 */

import { indexDefaults } from "./defaults.ts";
import type { IndexDoc, SearchIndex } from "./types.ts";

export interface Corpus {
  readonly source: string;
  /** Live documents: key → version. A version must change whenever the chunks would. */
  versions(signal?: AbortSignal): Promise<Map<string, number | string>>;
  load(keys: readonly string[], signal?: AbortSignal): Promise<IndexDoc[]>;
}

export interface SyncResult {
  upserted: string[];
  removed: string[];
}

export async function syncIndex(
  index: SearchIndex,
  corpus: Corpus,
  options: {
    /** Documents loaded at a time. Default: indexDefaults.sync.batch. */
    batch?: number;
    signal?: AbortSignal;
  } = {},
): Promise<SyncResult> {
  const batch = options.batch ?? indexDefaults.sync.batch;
  const [live, held] = await Promise.all([
    corpus.versions(options.signal),
    index.versions(corpus.source),
  ]);
  const stale = [...live].filter(([k, v]) => held.get(k) !== v).map(([k]) => k);
  const gone = [...held.keys()].filter((k) => !live.has(k));
  for (let i = 0; i < stale.length; i += batch) {
    options.signal?.throwIfAborted();
    const docs = await corpus.load(stale.slice(i, i + batch), options.signal);
    await index.upsert(docs.map((d) => ({ ...d, source: corpus.source })));
  }
  if (gone.length > 0) await index.remove(corpus.source, gone);
  return { upserted: stale, removed: gone };
}
