/**
 * The memory as a search corpus: one document per live note, one chunk per
 * non-blank line (attr `line` is its first 0-based index). A chunk's id is its line id (duplicates within a note are
 * indexed once), its time and author come from the line's metadata, so hits
 * can be filtered by who wrote them and when.
 *
 * Document versions are the store's, so `syncIndex` re-reads only the notes
 * that changed. Metadata-only changes (a confirmation) do not bump a version;
 * the attributes indexed here (author, origin kind, time) never change
 * without the content changing too.
 */

import type { Chunk, Corpus, IndexDoc } from "@rien7/agent-index";
import { splitLines } from "./core/lines.ts";
import { memoryDefaults } from "./defaults.ts";
import type { MemorySpace } from "./space.ts";

export function memoryCorpus(
  space: MemorySpace,
  options: { source?: string } = {},
): Corpus {
  const source = options.source ?? memoryDefaults.memoryCorpus.source;
  return {
    source,
    async versions(signal) {
      const { docs } = await space.load(signal);
      return new Map(
        [...docs].filter(([, d]) => !d.deleted).map(([k, d]) => [k, d.version]),
      );
    },
    async load(keys, signal) {
      const [{ snapshot, docs }, meta] = await Promise.all([
        space.load(signal),
        space.meta(),
      ]);
      const out: IndexDoc[] = [];
      for (const key of keys) {
        const text = snapshot.get(key);
        const doc = docs.get(key);
        if (text === undefined || !doc) continue;
        const seen = new Set<string>();
        const chunks: Chunk[] = [];
        for (const line of splitLines(text)) {
          if (!line.id || seen.has(line.id)) continue;
          seen.add(line.id);
          const m = meta.get(line.id);
          chunks.push({
            id: line.id,
            text: line.raw,
            attrs: m
              ? { line: line.index, author: m.author, origin: m.origin.kind }
              : { line: line.index },
            ...(m ? { at: m.origin.at } : {}),
          });
        }
        out.push({ source, key, version: doc.version, chunks });
      }
      return out;
    },
  };
}
