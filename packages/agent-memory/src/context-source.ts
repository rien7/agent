/**
 * The memory for the context engine (`@rien7/agent-context`):
 * - `memorySource`: the entry note and the catalog of notes in every
 *   session's stable context;
 * - `memoryResolver`: `memory:note/<key>` resolves to the note's card, so
 *   the catalog and links in notes lose nothing when lowered.
 *
 * - `memory.entry`: the entry note's text, ref `memory:note/<key>`.
 * - `memory.catalog`: one line per note, `- <key>: <title>`, newest change
 *   first. Change times are left out so an edit elsewhere is not drift.
 */

import {
  type Aliases,
  type Block,
  type Card,
  type ContextSource,
  extractRefs,
  pageText,
  type Resolver,
} from "@rien7/agent-context/core";
import { noteTitle } from "./core/catalog.ts";
import { memoryDefaults } from "./defaults.ts";
import type { MemorySpace } from "./space.ts";

export const MEMORY_REF_KIND = memoryDefaults.memorySource.kind;

export interface MemorySourceOptions {
  /** Default: memoryDefaults.memorySource.id. */
  id?: string;
  /** Ref kind for notes. Default: memoryDefaults.memorySource.kind. */
  kind?: string;
}

export function memorySource(
  space: MemorySpace,
  options: MemorySourceOptions = {},
): ContextSource {
  const id = options.id ?? memoryDefaults.memorySource.id;
  const kind = options.kind ?? memoryDefaults.memorySource.kind;
  const layout = space.policy.layout;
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
          ref: `${kind}/${layout.entry}`,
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
  };
}

/** Notes by ref: title, last change, the text paged, and the refs the note links to. */
export function memoryResolver(
  space: MemorySpace,
  options: { kind?: string; aliases?: Aliases; id?: string } = {},
): Resolver {
  const kind = options.kind ?? memoryDefaults.memoryResolver.kind;
  return {
    id: options.id ?? memoryDefaults.memoryResolver.id,
    kinds: [kind],
    async resolve(ref, { budget, cursor }) {
      const { snapshot, docs } = await space.load();
      const text = snapshot.get(ref.id);
      if (text === undefined) return null;
      const page = pageText(text, budget, cursor);
      const refs = [
        ...new Set(
          extractRefs(text, options.aliases ?? {}).map((f) => f.ref.text),
        ),
      ];
      const card: Card = {
        ref: ref.text,
        kind: ref.kind,
        title: noteTitle(ref.id, text),
        text: page.text,
      };
      const at = docs.get(ref.id)?.updatedAt;
      if (at) card.at = at;
      if (page.more !== undefined) card.more = page.more;
      if (refs.length > 0) card.refs = refs;
      return card;
    },
  };
}
