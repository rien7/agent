/**
 * Files: events appended to a JSON Lines file, blobs as files in a
 * directory.
 */

import { appendFile, mkdir, readFile, writeFile } from "node:fs/promises";
import { dirname, join } from "node:path";
import type { BlobStore, TelemetrySink } from "./recorder.ts";
import { jsonlSink } from "./sinks.ts";

/** Each event as one line of `path` (its directory is made). */
export function fileSink(path: string): TelemetrySink & {
  flush(): Promise<void>;
} {
  let made = false;
  return jsonlSink({
    write: async (lines) => {
      if (!made) {
        await mkdir(dirname(path), { recursive: true });
        made = true;
      }
      await appendFile(path, lines, "utf8");
    },
  });
}

/** Blobs as `<dir>/<id>.txt`. */
export function dirBlobs(dir: string): BlobStore {
  let made = false;
  const file = (id: string) =>
    join(dir, `${id.replace(/[^A-Za-z0-9_-]/g, "_")}.txt`);
  return {
    async put(id, text) {
      if (!made) {
        await mkdir(dir, { recursive: true });
        made = true;
      }
      await writeFile(file(id), text, { encoding: "utf8", flag: "wx" }).catch(
        (e: NodeJS.ErrnoException) => {
          if (e.code !== "EEXIST") throw e;
        },
      );
    },
    async get(id) {
      return readFile(file(id), "utf8").catch(() => null);
    },
  };
}
