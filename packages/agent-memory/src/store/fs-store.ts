/**
 * Directory store: documents are plain files under `root`, bookkeeping
 * (versions, revisions, line metadata, state) lives in `stateDir`, which
 * should sit outside anything an agent can write to.
 *
 * Files edited behind the store's back (by a person, an editor, git) are
 * picked up on the next call and recorded as a revision attributed to
 * what `external` says (else `externalAuthor`). One process per directory: there is no cross-process
 * lock, and no `commit` (callers fall back to ordered writes).
 *
 * A write is on disk, whole, before it is answered, as far as the file system
 * lets a program ask for that. A line of history that cannot be read is
 * skipped and told (`onProblem`); the rest stays readable.
 *
 * `clear` is many deletions, not one: interrupted, it is to be called again.
 *
 * Node / Bun only (node:fs).
 */

import { createHash, randomUUID } from "node:crypto";
import {
  mkdir,
  open,
  readdir,
  readFile,
  rename,
  rm,
  rmdir,
} from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { validKey } from "../core/keys.ts";
import type { Attribution, Author, LineMeta } from "../core/lineage.ts";
import { hash } from "../core/lines.ts";
import {
  checkHistoryLimits,
  type HistoryLimits,
  retained,
} from "../core/retention.ts";
import { writtenAt } from "../core/time.ts";
import { memoryDefaults } from "../defaults.ts";
import type {
  Doc,
  DocInfo,
  MemoryStore,
  Revision,
  WriteResult,
} from "./types.ts";

/** A file changed outside the store, about to become a revision. */
export interface ExternalChange {
  key: string;
  /** null: the file is gone. */
  content: string | null;
}

/** Who made an external change, and when if that is known (default: now, when the store finds it). */
export type ExternalSource = Omit<Attribution, "at"> & { at?: string };

/** A line of a document's history that could not be read, and was skipped. */
export interface HistoryProblem {
  /** The document's. */
  key: string;
  /** The history file. */
  path: string;
  /** From 1. */
  line: number;
  /** `unparsable`: not JSON (a torn write, say); `not_a_revision`: JSON of something else. */
  reason: "unparsable" | "not_a_revision";
}

export interface FsStoreOptions {
  root: string;
  stateDir: string;
  /** Who external edits are attributed to. Default: memoryDefaults.fsStore.externalAuthor. */
  externalAuthor?: Author;
  /**
   * Says what made one external change: the turn whose file tools are at
   * work, say. Asked when the store finds the change, on whichever call that
   * is, so a host that ends a turn lists the store first. It must not call
   * the store. Null, or a throw: `externalAuthor` alone.
   */
  external?: (
    change: ExternalChange,
  ) => ExternalSource | null | Promise<ExternalSource | null>;
  /**
   * How much history to keep per document; a revision goes when either limit
   * says so, at the document's next write or within a day. Default:
   * memoryDefaults.fsStore.history (everything).
   */
  history?: HistoryLimits;
  /**
   * Hears of each unreadable line of history once, when it is come across.
   * It stays in the file unless `history` has limits: then the next write
   * that trims the file leaves it out. It must not call the store.
   */
  onProblem?: (problem: HistoryProblem) => void;
  /** Which files under root are documents. Default: every file. */
  include?: (key: string) => boolean;
  clock?: () => Date;
}

interface IndexEntry {
  version: number;
  updatedAt: string;
  deleted: boolean;
  hash: string;
  size: number;
}
interface Index {
  docs: Record<string, IndexEntry>;
  /** The highest version of what was cleared. */
  floor?: number;
}
/** A line of a history file: with when it was recorded, where `at` is another time. */
type StoredRevision = Revision & { savedAt?: string };

/** The longest name every common file system takes, in bytes. */
const NAME_BYTES = 255;
const SWEEP_MS = 24 * 60 * 60_000;

/**
 * The bookkeeping file of a key. A key whose encoded name is too long gets
 * the start of it, `+` (which encoding never leaves) and a hash of the key;
 * what is in the file names its key in full.
 */
function fileFor(key: string, extension: string): string {
  const name = encodeURIComponent(key);
  if (name.length + extension.length <= NAME_BYTES) return name + extension;
  const digest = createHash("sha256").update(key).digest("hex").slice(0, 32);
  const start = name
    .slice(0, NAME_BYTES - extension.length - digest.length - 1)
    .replace(/%.?$/, "");
  return `${start}+${digest}${extension}`;
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

/** Puts a directory's entries on disk. Best effort: not every system can. */
async function syncDir(dir: string): Promise<void> {
  try {
    const d = await open(dir, "r");
    try {
      await d.sync();
    } finally {
      await d.close();
    }
  } catch {
    // The entry is there; only a crash of the whole system could undo it.
  }
}

/**
 * Replaces a file whole. Its content is on disk before its name points to it:
 * otherwise a crash could leave the name with a part of the content.
 */
async function atomicWrite(path: string, text: string): Promise<void> {
  const dir = dirname(path);
  const made = await mkdir(dir, { recursive: true });
  // A name of its own: one made from the file's could be too long.
  const tmp = join(dir, `.${randomUUID()}.tmp`);
  try {
    const file = await open(tmp, "w");
    try {
      await file.writeFile(text, "utf8");
      await file.sync();
    } finally {
      await file.close();
    }
    await rename(tmp, path);
  } catch (err) {
    await rm(tmp, { force: true });
    throw err;
  }
  await syncDir(dir);
  // Directories made for it are entries of the ones above.
  if (made)
    for (let d = dir; d.length >= made.length; d = dirname(d))
      await syncDir(dirname(d));
}

const isRevision = (v: unknown): v is StoredRevision => {
  const r = v as Partial<StoredRevision> | null;
  return (
    typeof r === "object" &&
    r !== null &&
    typeof r.key === "string" &&
    typeof r.version === "number" &&
    typeof r.at === "string" &&
    typeof r.attribution === "object" &&
    r.attribution !== null &&
    (r.content === null || typeof r.content === "string")
  );
};

/** What `atomicWrite` names a file until it is whole; one is left only by a crash. */
const LEFTOVER = /^\.[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}\.tmp$/;

async function walk(
  root: string,
  take = (name: string) => !name.endsWith(".tmp"),
  dir = root,
): Promise<string[]> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await readdir(dir, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const out: string[] = [];
  for (const e of entries) {
    const full = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await walk(root, take, full)));
    else if (e.isFile() && take(e.name))
      out.push(relative(root, full).split(sep).join("/"));
  }
  return out;
}

export function createFsStore(options: FsStoreOptions): MemoryStore {
  const { root, stateDir } = options;
  const clock = options.clock ?? (() => new Date());
  const include = options.include ?? (() => true);
  const externalAuthor =
    options.externalAuthor ?? memoryDefaults.fsStore.externalAuthor;
  const indexPath = join(stateDir, "index.json");
  const historyPath = (key: string) =>
    join(stateDir, "history", fileFor(key, ".jsonl"));
  const statePath = (name: string) =>
    join(stateDir, "state", fileFor(name, ".json"));
  const limits: HistoryLimits =
    options.history ?? memoryDefaults.fsStore.history;
  checkHistoryLimits(limits);
  const limited = limits.versions !== undefined || limits.days !== undefined;
  let queue: Promise<unknown> = Promise.resolve();

  /** Serialise every operation within this process. */
  const serial = <T>(fn: () => Promise<T>): Promise<T> => {
    const run = queue.then(fn, fn);
    queue = run.catch(() => {});
    return run;
  };

  const loadIndex = async (): Promise<Index> => {
    const text = await readText(indexPath);
    return text ? (JSON.parse(text) as Index) : { docs: {} };
  };
  const saveIndex = (index: Index) =>
    atomicWrite(indexPath, JSON.stringify(index));

  const told = new Set<string>();
  const tell = (problem: HistoryProblem, text: string) => {
    const digest = createHash("sha256").update(text).digest("hex");
    const id = `${problem.path}:${problem.line}:${digest}`;
    if (told.has(id)) return;
    told.add(id);
    try {
      options.onProblem?.(problem);
    } catch {
      // Reporting does not change what is read.
    }
  };
  /** The revisions in a key's history file; a line that is none is told and skipped. */
  const parse = (key: string, text: string) => {
    const out: StoredRevision[] = [];
    for (const [n, l] of text.split("\n").entries()) {
      if (l === "") continue;
      const bad = (reason: HistoryProblem["reason"]) =>
        tell({ key, path: historyPath(key), line: n + 1, reason }, l);
      let v: unknown;
      try {
        v = JSON.parse(l);
      } catch {
        bad("unparsable");
        continue;
      }
      if (isRevision(v)) out.push(v);
      else bad("not_a_revision");
    }
    return out;
  };
  const keep = (all: readonly StoredRevision[]) =>
    retained(all, limits, clock(), (r) => r.savedAt ?? r.at);
  const render = (all: readonly StoredRevision[]) =>
    all.map((r) => `${JSON.stringify(r)}\n`).join("");

  const appendRevision = async (rev: StoredRevision) => {
    const path = historyPath(rev.key);
    const prev = (await readText(path)) ?? "";
    await atomicWrite(
      path,
      limited
        ? render(keep([...parse(rev.key, prev), rev]))
        : // A torn last line has no end: what follows it is a line of its own.
          `${prev}${prev === "" || prev.endsWith("\n") ? "" : "\n"}${JSON.stringify(rev)}\n`,
    );
  };

  /** Days pass without writes too: once a day every document's history is looked at. */
  let swept: number | null = null;
  const sweep = async (index: Index) => {
    const now = clock().getTime();
    if (!limited || (swept !== null && now - swept < SWEEP_MS)) return;
    for (const key of Object.keys(index.docs)) {
      const all = parse(key, (await readText(historyPath(key))) ?? "");
      const kept = keep(all);
      if (kept.length < all.length)
        await atomicWrite(historyPath(key), render(kept));
    }
    swept = now;
  };

  const record = async (
    index: Index,
    key: string,
    content: string | null,
    attribution: Attribution,
    at: string,
  ) => {
    const cur = index.docs[key];
    const savedAt = clock().toISOString();
    const entry: IndexEntry = {
      version: (cur?.version ?? index.floor ?? 0) + 1,
      updatedAt: at,
      deleted: content === null,
      hash: content === null ? "" : hash(content),
      size: content?.length ?? 0,
    };
    index.docs[key] = entry;
    await appendRevision({
      key,
      version: entry.version,
      at,
      attribution,
      content,
      ...(savedAt === at ? {} : { savedAt }),
    });
    return entry;
  };

  /** Fold edits made outside the store into the index as revisions. */
  const reconcile = async (): Promise<Index> => {
    const index = await loadIndex();
    const onDisk = new Set(
      (await walk(root)).filter((k) => validKey(k) && include(k)),
    );
    let dirty = false;
    const found = async (key: string, content: string | null) => {
      let source: ExternalSource | null = null;
      try {
        source = (await options.external?.({ key, content })) ?? null;
      } catch {
        // Not knowing who does not keep the change from being recorded.
      }
      const now = clock();
      const at = writtenAt(source?.at, now) ?? now.toISOString();
      const attribution: Attribution = source
        ? { ...source, at }
        : {
            kind: externalAuthor === "owner" ? "owner" : "system",
            id: `external:${key}`,
            author: externalAuthor,
            at,
          };
      await record(index, key, content, attribution, at);
      dirty = true;
    };
    for (const key of onDisk) {
      const text = await readText(join(root, key));
      // Gone since the walk: a later call finds that.
      if (text === null) continue;
      const cur = index.docs[key];
      if (cur && !cur.deleted && cur.hash === hash(text)) continue;
      await found(key, text);
    }
    for (const [key, cur] of Object.entries(index.docs)) {
      if (cur.deleted || onDisk.has(key)) continue;
      await found(key, null);
    }
    if (dirty) await saveIndex(index);
    await sweep(index);
    return index;
  };

  const toInfo = (key: string, e: IndexEntry): DocInfo => ({
    key,
    version: e.version,
    updatedAt: e.updatedAt,
    deleted: e.deleted,
    size: e.size,
  });

  return {
    id: `fs:${root}`,
    list: () =>
      serial(async () => {
        const index = await reconcile();
        return Object.entries(index.docs)
          .map(([k, e]) => toInfo(k, e))
          .sort((a, b) => a.key.localeCompare(b.key));
      }),
    read: (key) =>
      serial(async (): Promise<Doc | null> => {
        if (!validKey(key)) return null;
        const index = await reconcile();
        const e = index.docs[key];
        if (!e) return null;
        const content = e.deleted
          ? ""
          : ((await readText(join(root, key))) ?? "");
        return { ...toInfo(key, e), content };
      }),
    write: (op) =>
      serial(async (): Promise<WriteResult> => {
        if (!validKey(op.key) || !include(op.key)) {
          return {
            ok: false,
            reason: "rejected",
            detail: `invalid key ${op.key}`,
          };
        }
        const at = writtenAt(op.at, clock());
        if (at === null)
          return {
            ok: false,
            reason: "rejected",
            detail: `invalid time ${op.at} for ${op.key}`,
          };
        const index = await reconcile();
        const cur = index.docs[op.key];
        if (op.base !== (cur?.version ?? 0)) {
          return {
            ok: false,
            reason: "conflict",
            current: cur ? toInfo(op.key, cur) : null,
          };
        }
        if (op.content === null && (!cur || cur.deleted)) {
          return {
            ok: false,
            reason: "rejected",
            detail: `nothing to delete at ${op.key}`,
          };
        }
        if (op.content === null) {
          await rm(join(root, op.key), { force: true });
          await syncDir(dirname(join(root, op.key)));
        } else
          try {
            await atomicWrite(join(root, op.key), op.content);
          } catch (err) {
            if ((err as NodeJS.ErrnoException).code !== "ENAMETOOLONG")
              throw err;
            return {
              ok: false,
              reason: "rejected",
              detail: `no file can be named ${op.key}`,
            };
          }
        const entry = await record(
          index,
          op.key,
          op.content,
          op.attribution,
          at,
        );
        await saveIndex(index);
        return { ok: true, doc: toInfo(op.key, entry) };
      }),
    clear: () =>
      serial(async () => {
        const index = await loadIndex();
        const files = [
          ...(await walk(root)).filter((k) => validKey(k) && include(k)),
          ...(await walk(root, (name) => LEFTOVER.test(name))),
        ];
        const left = new Set<string>();
        for (const key of files) {
          await rm(join(root, key), { force: true });
          for (let d = dirname(key); d !== "."; d = dirname(d)) left.add(d);
        }
        // Directories named after notes go too, where nothing else is in them.
        for (const d of [...left].sort((a, b) => b.length - a.length))
          await rmdir(join(root, d)).catch(() => undefined);
        await syncDir(root);
        for (const name of ["history", "state", "line-meta.json"])
          await rm(join(stateDir, name), { recursive: true, force: true });
        for (const name of await walk(stateDir, (n) => LEFTOVER.test(n)))
          await rm(join(stateDir, name), { force: true });
        // Last: until then the documents are known, and found to be gone.
        await saveIndex({
          docs: {},
          floor: Math.max(
            index.floor ?? 0,
            ...Object.values(index.docs).map((e) => e.version),
          ),
        });
      }),
    history: (key, { limit }) =>
      serial(async () => {
        await reconcile();
        return parse(key, (await readText(historyPath(key))) ?? "")
          .reverse()
          .slice(0, limit)
          .map(({ savedAt: _, ...revision }): Revision => revision);
      }),
    meta: {
      load: async () => {
        const text = await readText(join(stateDir, "line-meta.json"));
        return text ? (JSON.parse(text) as LineMeta[]) : [];
      },
      // In turn with the rest, or it could come back after a clear.
      save: (all) =>
        serial(() =>
          atomicWrite(join(stateDir, "line-meta.json"), JSON.stringify(all)),
        ),
    },
    state: {
      get: async (name) => {
        const text = await readText(statePath(name));
        return text ? JSON.parse(text) : undefined;
      },
      set: (name, value) =>
        serial(() => atomicWrite(statePath(name), JSON.stringify(value))),
    },
  };
}
