/**
 * A part of a space, as a space: what cannot be read is not there.
 *
 * It is not in the notes, the catalog, a search, a finding, what a watcher
 * hears or the text of a refusal; whether there is such a note is not to be
 * told from any of them. A write goes through the one space under it, with
 * its versions, metadata and watchers, so another part of the same space sees
 * it as somebody's change.
 *
 * The guard is asked about the part and not about the whole: one that holds a
 * single note could otherwise empty it, as that is little of all there is.
 *
 * Upkeep is the whole space's, and so is erasing it.
 */

import { estimateTokens } from "@rien7/agent-context/core";
import { catalog } from "./core/catalog.ts";
import { assess } from "./core/health.ts";
import { splitLines } from "./core/lines.ts";
import { metaOfPart } from "./core/part.ts";
import type { Loaded, MemorySpace } from "./space.ts";
import type { DocInfo, MemoryStore } from "./store/types.ts";
import { inner, type Within } from "./within.ts";

export interface NarrowOptions {
  /** Which notes there are, by key. Asked at every call, so it may change. */
  read: (key: string) => boolean;
  /** Which of those may be written, created and deleted. One that cannot be read cannot be written either. */
  write: (key: string) => boolean;
  /**
   * The note that takes the entry note's place in a session's opening (`read`
   * has to have it). The space's own entry note is not there then. Default:
   * the space's own, where it can be read.
   */
  entry?: string;
}

export function narrowSpace(
  space: MemorySpace,
  options: NarrowOptions,
): MemorySpace {
  const under = inner.get(space);
  if (!under) throw new Error("narrowSpace: not a space of openMemory");
  const { clock } = under;
  const own = space.policy.layout.entry;
  const entry = options.entry ?? own;
  const policy = {
    ...space.policy,
    layout: { ...space.policy.layout, entry },
  };
  const seen: Within = (key) =>
    (key === entry || key !== own) && under.seen(key) && options.read(key);
  const writable = (key: string) =>
    seen(key) && options.write(key) && (space.writable?.(key) ?? true);

  const part = <A>(all: ReadonlyMap<string, A>) =>
    new Map([...all].filter(([key]) => seen(key)));
  const load = async (signal?: AbortSignal): Promise<Loaded> => {
    const { snapshot, docs } = await space.load(signal);
    return { snapshot: part(snapshot), docs: part(docs) };
  };

  const metaIn = async () => {
    const all = await under.whole();
    const live = metaOfPart(
      all.meta,
      all.snapshot,
      seen,
      (key) => all.docs.get(key)?.updatedAt ?? "",
    );
    return { snapshot: part(all.snapshot), docs: part(all.docs), live };
  };

  const statsOf = (docs: ReadonlyMap<string, DocInfo>) =>
    [...docs.values()]
      .filter((d) => !d.deleted)
      .map((d) => ({ path: d.key, modifiedAt: d.updatedAt }));

  const apply: Under = async (changes, attribution, given, within) => {
    // The same words whether there is such a note or not.
    for (const key of changes.keys())
      if (!writable(key))
        return {
          ok: false,
          reason: "rejected",
          detail: `${key} cannot be written here`,
        };
    if (given.meta)
      return {
        ok: false,
        reason: "rejected",
        detail: "line metadata is for the whole space to be given",
      };
    return under.apply(
      changes,
      attribution,
      given,
      (key) => seen(key) && within(key),
    );
  };

  const notHere = async (): Promise<never> => {
    throw new Error("upkeep is for the whole space, not for a part of it");
  };

  const view: MemorySpace = {
    store: storeOf(space.store, seen),
    policy,
    part: true,
    writable,
    load,
    meta: async () => (await metaIn()).live,
    apply: (changes, attribution, given = {}) =>
      apply(changes, attribution, given, () => true),
    write: (key, content, attribution, given = {}) =>
      apply(new Map([[key, content]]), attribution, given, () => true),
    watch: (changed) =>
      space.watch(({ keys, attribution }) => {
        const mine = keys.filter(seen);
        if (mine.length > 0) changed({ keys: mine, attribution });
      }),
    async blame(key) {
      const { snapshot, live } = await metaIn();
      return splitLines(snapshot.get(key) ?? "").map((line) => ({
        line,
        meta: line.id ? (live.get(line.id) ?? null) : null,
      }));
    },
    async catalog() {
      const { snapshot, docs } = await load();
      return catalog(snapshot, statsOf(docs), policy.layout);
    },
    async findings({ shared } = {}) {
      const { snapshot, docs, live } = await metaIn();
      return assess({
        snapshot,
        stats: statsOf(docs),
        meta: live,
        budget: policy.budget,
        now: clock(),
        layout: policy.layout,
        policy: policy.health,
        ...(shared ? { shared } : {}),
      });
    },
    async entryTokens() {
      return estimateTokens((await load()).snapshot.get(entry) ?? "");
    },
    checkpoint: notHere,
    recover: notHere,
    plan: notHere,
    stage: notHere,
    fail: notHere,
  };
  inner.set(view, { apply, clock, whole: under.whole, seen });
  return view;
}

type Under = NonNullable<ReturnType<typeof inner.get>>["apply"];

/** The part of a store there is to read. Writes are for the space, which asks the guard. */
function storeOf(store: MemoryStore, seen: Within): MemoryStore {
  // No `changes`: its cursor moves with every write, also with those outside.
  const { history, search } = store;
  return {
    id: store.id,
    list: async (signal) =>
      (await store.list(signal)).filter((d) => seen(d.key)),
    read: async (key, signal) => (seen(key) ? store.read(key, signal) : null),
    write: async () => ({
      ok: false,
      reason: "rejected",
      detail: "write through the space, not its store",
    }),
    ...(history
      ? {
          history: async (key, opts, signal) =>
            seen(key) ? history.call(store, key, opts, signal) : [],
        }
      : {}),
    ...(search
      ? {
          async search(q, { limit }, signal) {
            // What is not to be seen must not take the place of what is.
            for (let most = limit; ; most *= 4) {
              const hits = await search.call(store, q, { limit: most }, signal);
              const mine = hits.filter((h) => seen(h.key));
              if (mine.length >= limit || hits.length < most)
                return mine.slice(0, limit);
            }
          },
        }
      : {}),
  };
}
