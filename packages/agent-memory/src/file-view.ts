/**
 * File view: the memory materialised as a directory, so an agent can edit it
 * with its runtime's own file tools. A turn's changes are the difference
 * between the directory and what was last synced; `capture` sends them
 * through `space.apply` with the turn's attribution.
 *
 * The store is authoritative. When the store moved under a changed file, the
 * store's version wins, the file is rewritten and the discarded local text is
 * returned as a conflict for the host to show the agent. A guard hold changes
 * nothing on either side, so the next capture tries again.
 *
 * A note the space does not let be written (`MemorySpace.writable`) is a
 * read-only file. A tool may replace it all the same: then the change is
 * undone and told as `refused`, and the rest of the turn's changes go through.
 *
 * Node / Bun only (node:fs).
 */

import { randomUUID } from "node:crypto";
import {
  chmod,
  mkdir,
  readdir,
  readFile,
  rename,
  rm,
  writeFile,
} from "node:fs/promises";
import { dirname, join, relative, sep } from "node:path";
import type { Violation } from "./core/guard.ts";
import { validKey } from "./core/keys.ts";
import type { Attribution } from "./core/lineage.ts";
import { memoryDefaults } from "./defaults.ts";
import { inLayout, type MemorySpace } from "./space.ts";

export interface Conflict {
  key: string;
  /** Local text that was discarded; null when the local side had deleted the file. */
  lost: string | null;
  /** Store version that was kept. */
  kept: number;
}

/** A change to a note that may not be written; the file is as the store has it again. */
export interface Refused {
  key: string;
  /** Local text that was discarded; null when the local side had deleted the file. */
  lost: string | null;
}

export type CaptureResult = {
  /** Files that are not notes. */
  strays: string[];
  /** Undone already, whatever became of the rest. */
  refused: Refused[];
} & (
  | { ok: true; written: string[]; conflicts: Conflict[] }
  | { ok: false; reason: "guard"; violations: Violation[] }
  | { ok: false; reason: "rejected"; detail: string }
);

export interface FileView {
  readonly dir: string;
  /** Write the store's documents into the directory and take them as the base. */
  materialize(): Promise<void>;
  /** Send local changes to the store. `mode` default: memoryDefaults.capture.mode. */
  capture(
    attribution: Attribution,
    options?: { mode?: "turn" | "job" },
  ): Promise<CaptureResult>;
  /** Bring store changes into files the agent has not touched since the last sync. */
  refresh(): Promise<{ updated: string[] }>;
}

interface Base {
  content: string;
  version: number;
  /** The file was made read-only. */
  locked: boolean;
}

async function scan(dir: string, at = dir): Promise<string[]> {
  let entries: import("node:fs").Dirent[];
  try {
    entries = await readdir(at, { withFileTypes: true });
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === "ENOENT") return [];
    throw err;
  }
  const out: string[] = [];
  for (const e of entries) {
    const full = join(at, e.name);
    if (e.isDirectory()) out.push(...(await scan(dir, full)));
    else if (e.isFile()) out.push(relative(dir, full).split(sep).join("/"));
  }
  return out;
}

export function createFileView(space: MemorySpace, dir: string): FileView {
  const layout = space.policy.layout;
  let base = new Map<string, Base>();

  const pathOf = (key: string) => join(dir, ...key.split("/"));
  const locked = (key: string) => space.writable?.(key) === false;
  const setLocked = async (key: string, on: boolean) => {
    if (validKey(key)) await chmod(pathOf(key), on ? 0o444 : 0o644);
  };
  const put = async (key: string, content: string | null) => {
    if (!validKey(key)) return;
    const path = pathOf(key);
    // Not every system replaces or removes a file that is read-only, and one
    // may be so from a view before this one.
    await chmod(path, 0o644).catch(() => undefined);
    if (content === null) {
      await rm(path, { force: true });
      return;
    }
    await mkdir(dirname(path), { recursive: true });
    // A name of its own: one made from the file's could be too long.
    const tmp = join(dirname(path), `.${randomUUID()}.tmp`);
    await writeFile(tmp, content, "utf8");
    if (locked(key)) await chmod(tmp, 0o444);
    await rename(tmp, path);
  };

  const local = async (): Promise<{
    files: Map<string, string>;
    strays: string[];
  }> => {
    const files = new Map<string, string>();
    const strays: string[] = [];
    for (const key of await scan(dir)) {
      if (key.endsWith(".tmp")) continue;
      if (!validKey(key) || !inLayout(key, layout)) {
        strays.push(key);
        continue;
      }
      files.set(key, await readFile(pathOf(key), "utf8"));
    }
    return { files, strays: strays.sort() };
  };

  const view: FileView = {
    dir,
    async materialize() {
      const { snapshot, docs } = await space.load();
      const { files } = await local();
      for (const key of files.keys())
        if (!snapshot.has(key)) await put(key, null);
      const next = new Map<string, Base>();
      for (const [key, content] of snapshot) {
        if (!inLayout(key, layout)) continue;
        await put(key, content);
        next.set(key, {
          content,
          version: docs.get(key)?.version ?? 0,
          locked: locked(key),
        });
      }
      base = next;
    },

    async capture(attribution, options = {}) {
      const { files, strays } = await local();
      const changes = new Map<string, string | null>();
      for (const [key, content] of files)
        if (base.get(key)?.content !== content) changes.set(key, content);
      for (const key of base.keys())
        if (!files.has(key)) changes.set(key, null);

      // One of these would have the whole write rejected, now and every time after.
      const refused: Refused[] = [];
      for (const [key, lost] of [...changes].sort(([a], [b]) =>
        a < b ? -1 : 1,
      )) {
        if (!locked(key)) continue;
        changes.delete(key);
        refused.push({ key, lost });
        const b = base.get(key);
        await put(key, b?.content ?? null);
        if (b) base.set(key, { ...b, locked: true });
      }

      const conflicts: Conflict[] = [];
      const written: string[] = [];
      while (changes.size > 0) {
        const bases = new Map(
          [...changes.keys()].map((k) => [k, base.get(k)?.version ?? 0]),
        );
        const r = await space.apply(changes, attribution, {
          mode: options.mode ?? memoryDefaults.capture.mode,
          bases,
        });
        if (r.ok) {
          for (const doc of r.docs) {
            const content = changes.get(doc.key);
            if (content === null || content === undefined) base.delete(doc.key);
            else
              base.set(doc.key, {
                content,
                version: doc.version,
                locked: base.get(doc.key)?.locked ?? false,
              });
            written.push(doc.key);
          }
          break;
        }
        if (r.reason === "guard")
          return {
            ok: false,
            reason: "guard",
            violations: r.violations,
            strays,
            refused,
          };
        if (r.reason === "rejected")
          return {
            ok: false,
            reason: "rejected",
            detail: r.detail,
            strays,
            refused,
          };
        // The store moved under this key: keep the store's version, report what was lost.
        const doc = await space.store.read(r.key);
        const remote = doc && !doc.deleted ? doc.content : null;
        conflicts.push({
          key: r.key,
          lost: changes.get(r.key) ?? null,
          kept: doc?.version ?? 0,
        });
        await put(r.key, remote);
        if (remote === null) base.delete(r.key);
        else
          base.set(r.key, {
            content: remote,
            version: doc?.version ?? 0,
            locked: locked(r.key),
          });
        changes.delete(r.key);
      }
      await view.refresh();
      return { ok: true, written: written.sort(), conflicts, strays, refused };
    },

    async refresh() {
      const { snapshot, docs } = await space.load();
      const { files } = await local();
      const updated: string[] = [];
      const keys = new Set([...snapshot.keys(), ...base.keys()]);
      for (const key of keys) {
        if (!inLayout(key, layout)) continue;
        const b = base.get(key);
        const remote = snapshot.get(key);
        const version = docs.get(key)?.version ?? 0;
        const mine = files.get(key);
        const untouched = b ? mine === b.content : mine === undefined;
        if (!untouched) continue;
        if (b && b.version === version) {
          // What may be written can change with the note as it was.
          if (b.locked !== locked(key)) {
            await setLocked(key, !b.locked);
            base.set(key, { ...b, locked: !b.locked });
          }
          continue;
        }
        if (!b && remote === undefined) continue;
        await put(key, remote ?? null);
        if (remote === undefined) base.delete(key);
        else base.set(key, { content: remote, version, locked: locked(key) });
        updated.push(key);
      }
      return { updated: updated.sort() };
    },
  };
  return view;
}
