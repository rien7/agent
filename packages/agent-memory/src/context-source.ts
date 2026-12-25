/**
 * The memory as a context source (`@rien7/agent-context`): the entry note
 * and the catalog of notes go into every session's stable context, and every
 * note resolves by ref, so the catalog loses nothing when it is lowered.
 *
 * - `memory.entry`: the entry note's text, ref `memory:doc/<key>`.
 * - `memory.catalog`: one line per note, `- <key>: <title>`, newest change
 *   first. Change times are left out so an edit elsewhere is not drift.
 */

import type { Block, ContextSource } from "@rien7/agent-context/core";
import type { MemorySpace } from "./space.ts";

export interface MemorySourceOptions {
  id?: string;
  /** Ref kind for documents; default `memory:doc`. */
  kind?: string;
}

export function memorySource(
  space: MemorySpace,
  options: MemorySourceOptions = {},
): ContextSource {
  const id = options.id ?? "memory";
  const kind = options.kind ?? "memory:doc";
  const layout = space.policy.layout;
  const refOf = (key: string) => `${kind}/${key}`;
  return {
    id,
    async blocks() {
      const { snapshot } = await space.load();
      const out: Block[] = [];
      const entry = snapshot.get(layout.entry);
      if (entry !== undefined && entry.trim() !== "")
        out.push({
          id: `${id}.entry`,
          source: id,
          delivery: "stable",
          text: entry,
          priority: 100,
          ref: refOf(layout.entry),
        });
      const { entries } = await space.catalog();
      if (entries.length > 0)
        out.push({
          id: `${id}.catalog`,
          source: id,
          delivery: "stable",
          text: entries.map((e) => `- ${e.path}: ${e.title}`).join("\n"),
          summary: `${entries.length} notes`,
          priority: 50,
        });
      return out;
    },
    async resolve(ref) {
      if (!ref.startsWith(`${kind}/`)) return null;
      const key = ref.slice(kind.length + 1);
      return (await space.load()).snapshot.get(key) ?? null;
    },
  };
}
