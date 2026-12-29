/**
 * What a stdio server would run, read off the disk now (`subjectOf`), and
 * word of what is approved among the agents of one process (`trustOf`).
 */

import { createHash } from "node:crypto";
import { constants } from "node:fs";
import {
  access,
  readdir,
  readFile,
  readlink,
  realpath,
  stat,
} from "node:fs/promises";
import { delimiter, isAbsolute, join, relative, resolve } from "node:path";
import type { TrustStore, TrustSubject } from "./trust.ts";
import type { McpServerSpec } from "./types.ts";

export type StdioSpec = Extract<McpServerSpec, { command: string }>;

const sha = (data: string | Uint8Array) =>
  createHash("sha256").update(data).digest("hex");

const statOf = (p: string) => stat(p).catch(() => null);

/** Where the system would find the program; null: nowhere. */
async function programOf(
  command: string,
  cwd: string,
  path: string,
): Promise<string | null> {
  const windows = process.platform === "win32";
  const places =
    command.includes("/") || (windows && command.includes("\\"))
      ? [resolve(cwd, command)]
      : path.split(delimiter).map((dir) => resolve(cwd, dir, command));
  const endings = windows
    ? ["", ...(process.env.PATHEXT ?? ".EXE;.CMD;.BAT").split(";")]
    : [""];
  for (const place of places)
    for (const ending of endings) {
      const file = place + ending;
      const runs = await access(file, constants.X_OK).then(
        () => true,
        () => false,
      );
      if (runs && (await statOf(file))?.isFile()) return file;
    }
  return null;
}

const inside = (dir: string, p: string) => {
  const r = relative(dir, p);
  return r === "" || (!r.startsWith("..") && !isAbsolute(r));
};

/**
 * The content of a file, or of all there is in a directory. Links are
 * followed, but for one to a directory outside `root`, which is what it says.
 * Each directory is read once (`seen`): links may lead to it many ways, or
 * back up. Throws when some of it cannot be read.
 */
async function contentOf(
  p: string,
  root: string,
  seen = new Set<string>(),
): Promise<string> {
  const s = await stat(p);
  if (s.isFile()) return sha(await readFile(p));
  const real = await realpath(p);
  if (!s.isDirectory() || seen.has(real) || !inside(root, real)) return real;
  seen.add(real);
  const names = (await readdir(p, { withFileTypes: true })).sort((a, b) =>
    a.name < b.name ? -1 : 1,
  );
  const lines: string[][] = [];
  for (const e of names) {
    const at = join(p, e.name);
    const link = e.isSymbolicLink() ? await readlink(at) : "";
    const gone = link !== "" && !(await statOf(at));
    lines.push([e.name, link, gone ? "" : await contentOf(at, root, seen)]);
  }
  return sha(JSON.stringify(lines));
}

/** The paths a word of a command line may name: itself, and what is in it (`--flag=path`, a shell's script). */
function* pathsIn(word: string, root: string): Generator<string> {
  yield word;
  yield* word.split(/[\s'"`;|&()<>=,:]+/).filter(Boolean);
  // The plugin's own path may have any of those in it.
  for (
    let i = word.indexOf(root);
    i >= 0;
    i = word.indexOf(root, i + root.length)
  ) {
    const rest = word.slice(i + root.length);
    yield root + rest;
    yield root + (/^[^\s'"`;|&()<>=,:]*/.exec(rest)?.[0] ?? "");
  }
}

/** Read what `spec` would run now. `root`: the plugin's directory; absent, it has no files of its own. Throws when a file it names cannot be read. */
export async function subjectOf(
  spec: StdioSpec,
  o: { cwd?: string | undefined; root?: string | undefined },
): Promise<TrustSubject> {
  const cwd = resolve(o.cwd ?? ".");
  const args = [...(spec.args ?? [])];
  const command =
    (await programOf(
      spec.command,
      cwd,
      spec.env?.PATH ?? process.env.PATH ?? "",
    )) ?? spec.command;

  const files = new Map<string, string>();
  if (o.root !== undefined) {
    const root = resolve(o.root);
    const real = await realpath(root).catch(() => root);
    const named = new Set<string>([command]);
    for (const word of [spec.command, ...args])
      for (const p of pathsIn(word, root)) if (p) named.add(resolve(cwd, p));
    for (const p of named) {
      if (files.has(p) || p.includes("\0") || !(await statOf(p))) continue;
      if (inside(root, p) || inside(real, await realpath(p)))
        files.set(p, await contentOf(p, real));
    }
    // Relative to the plugin, as a person knows them.
    const own = [...files].map(([p, hash]): [string, string] => [
      inside(root, p) ? relative(root, p) || "." : p,
      hash,
    ]);
    files.clear();
    for (const [p, hash] of own) files.set(p, hash);
  }
  const byName = <A>(m: Iterable<[string, A]>) =>
    [...m].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
  const env = byName(Object.entries(spec.env ?? {}));
  const found = byName(files);
  return {
    hash: sha(
      JSON.stringify([
        "stdio",
        command,
        args,
        cwd,
        env.map(([name, value]) => [name, sha(value)]),
        found,
      ]),
    ),
    command,
    args,
    cwd,
    env: env.map(([name]) => name),
    files: found.map(([path, hash]) => ({ path, hash })),
  };
}

type Said = (hash: string, what: "approved" | "revoked") => void;

/** A trust store as the kit uses it: whoever has it hears what is said through any of them. */
export interface Trust {
  approved(hash: string): Promise<boolean>;
  approve(hash: string, by: string, at: number): Promise<void>;
  revoke(hashes: Iterable<string>): Promise<void>;
  watch(f: Said): () => void;
}

const trusts = new WeakMap<TrustStore, Trust>();

export function trustOf(store: TrustStore): Trust {
  const had = trusts.get(store);
  if (had) return had;
  const watchers = new Set<Said>();
  const tell: Said = (hash, what) => {
    for (const f of [...watchers]) f(hash, what);
  };
  const made: Trust = {
    approved: async (hash) => {
      const r = await store.get(hash);
      return typeof r === "object" && r !== null;
    },
    async approve(hash, by, at) {
      await store.put(hash, { by, at });
      tell(hash, "approved");
    },
    async revoke(hashes) {
      for (const hash of new Set(hashes)) {
        await store.revoke(hash);
        tell(hash, "revoked");
      }
    },
    watch(f) {
      watchers.add(f);
      return () => void watchers.delete(f);
    },
  };
  trusts.set(store, made);
  return made;
}
