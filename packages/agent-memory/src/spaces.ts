/**
 * More spaces beside an agent's own: notes it shares with others, or that
 * matter only at times. The tools take a space by name (`memoryTools`,
 * `spaces`); what the notes say stays out of a session's opening, which has
 * one line per space.
 *
 * Others write in them while a session runs. What the session read of a
 * space, and the notes there were when it first named it, are kept here
 * (`given`), so that the source can say what others changed and added in it
 * since: stable context that the opening did not have, which
 * the engine tells as its delta, again after a compaction, and takes back
 * when it no longer holds. A new session has named none, so it is told
 * nothing.
 *
 * One of these for each conversation.
 */

import {
  type Block,
  type ContextSource,
  estimateTokens,
} from "@rien7/agent-context/core";
import {
  changesSince,
  changesText,
  edited,
  type GivenNotes,
  gave,
  listed,
} from "./core/given.ts";
import { memoryDefaults } from "./defaults.ts";
import type { MemorySpace } from "./space.ts";

export interface NamedSpace {
  /** What the tools call it. */
  name: string;
  space: MemorySpace;
  /** What it is about, on its line in the context. */
  about?: string;
}

/** What the tools tell of a session's reading and writing in the named spaces. */
export interface GivenNotesLog {
  /**
   * A call names the space. The notes there are, for `gave`; null: the
   * session knows the space already. Ask before the call does anything: from
   * here on the session knows the space, whatever comes of the call, and a
   * note that somebody makes after that is told to it as new.
   */
  there(space: string): Promise<readonly string[] | null>;
  listed(space: string, keys: readonly string[]): Promise<void>;
  /** It has this text of the note; null: it deleted it. `there`: what `there()` said. */
  gave(
    space: string,
    key: string,
    doc: { version: number; text: string } | null,
    there: readonly string[] | null,
  ): Promise<void>;
  edited(
    space: string,
    key: string,
    change: { from: string; to: string; all: boolean; base: number },
    doc: { version: number; text: string },
  ): Promise<void>;
}

export interface MemorySpacesOptions {
  /**
   * The spaces there are now; read at every call and every turn, and whenever
   * a watched one changes. A watcher follows a space from the first time it is
   * read here: for one added in between, `names()` reads the list.
   */
  spaces: () => readonly NamedSpace[];
  /** Where what the session was given is kept, for a session resumed after a restart. Default: in memory. */
  store?: {
    get(key: string): Promise<unknown>;
    put(key: string, value: unknown): Promise<void>;
  };
  /** The source's id. Default: `<memoryDefaults.memorySource.id>.spaces`. */
  id?: string;
  /** False: no list of the spaces in the context (the host gives its own). */
  list?: boolean;
  /** Default: memoryDefaults.memorySource.changesTokens. */
  changesTokens?: number;
}

export interface MemorySpaces {
  get(name: string): NamedSpace | undefined;
  names(): string[];
  source: ContextSource;
  given: GivenNotesLog;
  /**
   * A note for the session to be given by other means than the memory tools
   * (a tool of the host's own that returns it): from here on the session is
   * told of others' changes to it, and of notes they make in the space.
   * Null: no such space or note; one made there later is told all the same.
   */
  read(
    space: string,
    key: string,
  ): Promise<{ content: string; version: number } | null>;
}

interface Given {
  /** The session it is about (`ContextScope.session`). */
  session: string | null;
  spaces: Record<string, GivenNotes>;
}

const KEY = "given";

export function memorySpaces(options: MemorySpacesOptions): MemorySpaces {
  const id = options.id ?? `${memoryDefaults.memorySource.id}.spaces`;
  const { store } = options;
  const budget =
    options.changesTokens ?? memoryDefaults.memorySource.changesTokens;
  /** Each `watch`, with its subscription to every space there was when the list was last read. */
  const watches = new Set<{
    on: Map<MemorySpace, () => void>;
    changed: () => void;
  }>();
  const follow = (now: ReadonlySet<MemorySpace>) => {
    for (const w of watches) {
      for (const [space, off] of w.on)
        if (!now.has(space)) {
          off();
          w.on.delete(space);
        }
      for (const space of now)
        if (!w.on.has(space))
          w.on.set(
            space,
            space.watch(() => {
              try {
                all();
              } catch {
                // The list is wrong now, which the next call says; this space did change.
              }
              // Taken off the list by now: not one of these any more.
              if (w.on.has(space)) w.changed();
            }),
          );
    }
  };
  const all = () => {
    const out = new Map<string, NamedSpace>();
    for (const s of options.spaces()) {
      if (out.has(s.name)) throw new Error(`two spaces are named ${s.name}`);
      out.set(s.name, s);
    }
    follow(new Set([...out.values()].map((s) => s.space)));
    return out;
  };

  let state: Given | null = null;
  const load = async (): Promise<Given> => {
    const stored = state ? null : await store?.get(KEY);
    state ??= (stored as Given | null | undefined) ?? {
      session: null,
      spaces: {},
    };
    return state;
  };
  // One change at a time, in the order they were made. One that cannot be
  // kept fails no call: the note was read or written, and what is lost is
  // being told of a later change to it.
  let queue: Promise<unknown> = Promise.resolve();
  const change = (
    space: string,
    fn: (was: GivenNotes | undefined) => Promise<GivenNotes | undefined>,
  ): Promise<void> => {
    const run = queue.then(async () => {
      const before = await load();
      const next = await fn(before.spaces[space]);
      if (!next || state !== before) return;
      state = { ...before, spaces: { ...before.spaces, [space]: next } };
      await store?.put(KEY, state);
    });
    const settled = run.catch(() => undefined);
    queue = settled;
    return settled;
  };
  /** It knows of the space, and of these notes in it, unless it did before. */
  const met = (space: string, keys: readonly string[]) =>
    change(space, async (was) => (was ? undefined : listed(was, keys)));
  const given: GivenNotesLog = {
    async there(space) {
      try {
        await queue;
        if ((await load()).spaces[space]) return null;
        const docs = await all().get(space)?.space.store.list();
        if (!docs) return null;
        const keys = docs.filter((d) => !d.deleted).map((d) => d.key);
        await met(space, keys);
        return keys;
      } catch {
        // The call itself says what is wrong with the space.
        return null;
      }
    },
    listed: (space, keys) => change(space, async (was) => listed(was, keys)),
    gave: (space, key, doc, there) =>
      change(space, async (was) =>
        // Neither: a new session began meanwhile, and that one was given nothing.
        was || there ? gave(was, key, doc, there ?? []) : undefined,
      ),
    edited: (space, key, of, doc) =>
      change(space, async (was) => edited(was, key, of, doc)),
  };

  const source: ContextSource = {
    id,
    async blocks(scope) {
      const spaces = [...all().values()];
      const out: Block[] = [];
      if (options.list !== false && spaces.length > 0)
        out.push({
          id: `${id}.list`,
          source: id,
          delivery: "stable",
          text: spaces
            .map((s) => `- ${s.name}${s.about ? `: ${s.about}` : ""}`)
            .join("\n"),
          summary: `${spaces.length} more spaces of notes`,
          priority: 90,
        });
      // An opening is of a session that has read nothing, and may not come about.
      if (scope.session === undefined) return out;
      // What was read under way is in before it is compared.
      await queue;
      const known = await load();
      if (known.session !== scope.session) {
        // Another session than the one that read them.
        state = { session: scope.session, spaces: {} };
        return out;
      }
      let left = budget;
      for (const s of spaces) {
        const was = known.spaces[s.name];
        if (!was) continue;
        const changes = changesSince(was, (await s.space.load()).snapshot);
        if (changes.length === 0) continue;
        const text = changesText(changes, left);
        left = Math.max(0, left - estimateTokens(text));
        out.push({
          id: `${id}.changed.${s.name}`,
          source: id,
          delivery: "stable",
          text,
          summary: `${changes.length} notes of ${s.name} changed`,
          priority: 80,
        });
      }
      return out;
    },
    watch(_conversation, changed) {
      const w = { on: new Map<MemorySpace, () => void>(), changed };
      watches.add(w);
      try {
        all();
      } catch (err) {
        watches.delete(w);
        throw err;
      }
      return () => {
        watches.delete(w);
        for (const off of w.on.values()) off();
        w.on.clear();
      };
    },
  };

  return {
    get: (name) => all().get(name),
    names: () => [...all().keys()],
    source,
    given,
    async read(name, key) {
      const now = await all().get(name)?.space.load();
      if (!now) return null;
      const content = now.snapshot.get(key);
      if (content === undefined) {
        await met(name, [...now.snapshot.keys()]);
        return null;
      }
      const version = now.docs.get(key)?.version ?? 0;
      const doc = { version, text: content };
      await given.gave(name, key, doc, [...now.snapshot.keys()]);
      return { content, version };
    },
  };
}
