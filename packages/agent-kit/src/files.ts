/**
 * Helpers for `files` (`InboxFiles`), for hosts on one machine:
 *
 * - `fileCache`: `open` that brings an attachment to a local path once,
 *   through the host's `fetch` (a URL, a messenger's file id, a blob key).
 * - `localFiles`: `attach` for files under some directories only: what the
 *   agent wrote in its workspace, say. Anything else is refused.
 */

import { mkdir, realpath, rename, stat, writeFile } from "node:fs/promises";
import { basename, extname, isAbsolute, join, resolve, sep } from "node:path";
import { type Attachment, hashKey } from "@rien7/agent-inbox";

export interface FileCacheOptions {
  /** Where fetched files are kept. */
  dir: string;
  /** The bytes of an attachment; null: not available. */
  fetch(attachment: Attachment): Promise<Uint8Array | ArrayBuffer | null>;
}

/** `open`: a cached local copy per uri; an absolute path uri is taken as it is. */
export function fileCache(
  o: FileCacheOptions,
): (attachment: Attachment) => Promise<string | null> {
  const pending = new Map<string, Promise<string | null>>();
  const get = async (a: Attachment): Promise<string | null> => {
    if (isAbsolute(a.uri)) return (await exists(a.uri)) ? a.uri : null;
    const name = safeName(a.name) || "file";
    const dir = join(o.dir, hashKey(a.uri));
    const path = join(dir, name);
    if (await exists(path)) return path;
    const bytes = await o.fetch(a);
    if (!bytes) return null;
    await mkdir(dir, { recursive: true });
    const tmp = `${path}.${process.pid}.tmp`;
    await writeFile(
      tmp,
      bytes instanceof Uint8Array ? bytes : new Uint8Array(bytes),
    );
    await rename(tmp, path);
    return path;
  };
  return (a) => {
    const going = pending.get(a.uri);
    if (going) return going;
    const p = get(a).finally(() => pending.delete(a.uri));
    pending.set(a.uri, p);
    return p;
  };
}

/** `attach`: an existing file under one of `roots` (relative paths are taken from the first), as an attachment with its path as uri. */
export function localFiles(o: {
  roots: readonly string[];
}): (file: string) => Promise<Attachment | null> {
  return async (file) => {
    const first = o.roots[0];
    if (first === undefined) return null;
    let real: string;
    try {
      real = await realpath(resolve(first, file));
      const st = await stat(real);
      if (!st.isFile()) return null;
      const roots = await Promise.all(
        o.roots.map((r) => realpath(r).catch(() => null)),
      );
      if (!roots.some((r) => r && (real === r || real.startsWith(r + sep))))
        return null;
      const type = MEDIA[extname(real).toLowerCase()];
      return {
        name: basename(real),
        uri: real,
        size: st.size,
        ...(type ? { mediaType: type } : {}),
      };
    } catch {
      return null;
    }
  };
}

const exists = (p: string) =>
  stat(p).then(
    (s) => s.isFile(),
    () => false,
  );

const safeName = (name: string) =>
  basename(name)
    .replace(/[^\p{L}\p{N}._ -]/gu, "_")
    .slice(0, 120);

const MEDIA: Record<string, string> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
  ".pdf": "application/pdf",
  ".txt": "text/plain",
  ".md": "text/markdown",
  ".csv": "text/csv",
  ".json": "application/json",
  ".zip": "application/zip",
};
