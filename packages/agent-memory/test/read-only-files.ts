/**
 * Run by `narrow.test.ts` with a directory: a file view on a system that does
 * not replace or remove a read-only file, after another view made some.
 */
import { mock } from "bun:test";
import * as fs from "node:fs/promises";
import { join } from "node:path";

const real = { ...fs };
const refuse = async (path: string) => {
  const s = await real.stat(path).catch(() => null);
  if (s && (s.mode & 0o200) === 0)
    throw Object.assign(new Error(`EPERM: ${path}`), { code: "EPERM" });
};
mock.module("node:fs/promises", () => ({
  ...real,
  rename: async (from: string, to: string) => {
    await refuse(to);
    await real.rename(from, to);
  },
  rm: async (path: string, options?: Parameters<typeof real.rm>[1]) => {
    await refuse(path);
    await real.rm(path, options);
  },
}));

const { createFileView } = await import("../src/fs.ts");
const { createMemoryStore, narrowSpace, openMemory } = await import(
  "../src/index.ts"
);

const dir = process.argv[2] as string;
const space = openMemory({ store: createMemoryStore() });
const put = (key: string, text: string | null) =>
  space.write(key, text, {
    kind: "turn",
    id: "t",
    author: "agent",
    at: "2026-12-26T00:00:00.000Z",
  });
const part = narrowSpace(space, { read: () => true, write: () => false });
await put("notes/a.md", "one");
await put("notes/b.md", "gone later");
await createFileView(part, dir).materialize();
await put("notes/a.md", "two");
await put("notes/b.md", null);
await createFileView(part, dir).materialize();

const files: Record<string, string> = {};
for (const name of await real.readdir(join(dir, "notes")))
  files[`notes/${name}`] = await real.readFile(
    join(dir, "notes", name),
    "utf8",
  );
console.log(JSON.stringify({ files }));
