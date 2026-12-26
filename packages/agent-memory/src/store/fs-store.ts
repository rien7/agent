/**
 * Directory store: documents are plain files under `root`, bookkeeping
 * (versions, revisions, line metadata, state) lives in `stateDir`, which
 * should sit outside anything an agent can write to.
 *
 * Files edited behind the store's back (by a person, an editor, git) are
 * picked up on the next call and recorded as a revision attributed to
 * `externalAuthor`. One process per directory: there is no cross-process
 * lock, and no `commit` (callers fall back to ordered writes).
 *
 * Node / Bun only (node:fs).
 */

import {
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import { validKey } from "../core/keys.ts";
import type { Attribution, Author, LineMeta } from "../core/lineage.ts";
import { hash } from "../core/lines.ts";
import { memoryDefaults } from "../defaults.ts";
import type {
  Doc,
  DocInfo,
  MemoryStore,
  Revision,
  WriteResult,
} from "./types.ts";

export interface FsStoreOptions {
  root: string;
  stateDir: string;
  /** Who external edits are attributed to. Default: memoryDefaults.fsStore.externalAuthor. */
  externalAuthor?: Author;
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
}

async function readText(path: string): Promise<string | null> {
  try {
    return await readFile(path, "utf8");
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return null;
    throw err;
  }
}

async function atomicWrite(path: string, text: string): Promise<void> {
  await mkdir(dirname(path), { recursive: true });
  const tmp = `${path}.${process.pid}.${Date.now()}.tmp`;
  await writeFile(tmp, text, "utf8");
  await rename(tmp, path);
}

async function walk(root: string, dir = root): Promise<string[]> {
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
    if (e.isDirectory()) out.push(...(await walk(root, full)));
    else if (e.isFile() && !e.name.endsWith(".tmp"))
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
    join(stateDir, "history", `${encodeURIComponent(key)}.jsonl`);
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

  const appendRevision = async (rev: Revision) => {
    const path = historyPath(rev.key);
    const prev = (await readText(path)) ?? "";
    await atomicWrite(path, `${prev}${JSON.stringify(rev)}\n`);
  };

  const record = async (
    index: Index,
    key: string,
    content: string | null,
    attribution: Attribution,
  ) => {
    const cur = index.docs[key];
    const at = clock().toISOString();
    const entry: IndexEntry = {
      version: (cur?.version ?? 0) + 1,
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
    const external = (key: string): Attribution => ({
      kind: externalAuthor === "owner" ? "owner" : "system",
      id: `external:${key}`,
      author: externalAuthor,
      at: clock().toISOString(),
    });
    for (const key of onDisk) {
      const text = (await readText(join(root, key))) ?? "";
      const cur = index.docs[key];
      if (cur && !cur.deleted && cur.hash === hash(text)) continue;
      await record(index, key, text, external(key));
      dirty = true;
    }
    for (const [key, cur] of Object.entries(index.docs)) {
      if (cur.deleted || onDisk.has(key)) continue;
      await record(index, key, null, external(key));
      dirty = true;
    }
    if (dirty) await saveIndex(index);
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
        if (op.content === null) await rm(join(root, op.key), { force: true });
        else await atomicWrite(join(root, op.key), op.content);
        const entry = await record(index, op.key, op.content, op.attribution);
        await saveIndex(index);
        return { ok: true, doc: toInfo(op.key, entry) };
      }),
    history: (key, { limit }) =>
      serial(async () => {
        await reconcile();
        const text = (await readText(historyPath(key))) ?? "";
        return text
          .split("\n")
          .filter((l) => l !== "")
          .map((l) => JSON.parse(l) as Revision)
          .reverse()
          .slice(0, limit);
      }),
    meta: {
      load: async () => {
        const text = await readText(join(stateDir, "line-meta.json"));
        return text ? (JSON.parse(text) as LineMeta[]) : [];
      },
      save: (all) =>
        atomicWrite(join(stateDir, "line-meta.json"), JSON.stringify(all)),
    },
    state: {
      get: async (name) => {
        const text = await readText(
          join(stateDir, "state", `${encodeURIComponent(name)}.json`),
        );
        return text ? JSON.parse(text) : undefined;
      },
      set: (name, value) =>
        atomicWrite(
          join(stateDir, "state", `${encodeURIComponent(name)}.json`),
          JSON.stringify(value),
        ),
    },
  };
}
