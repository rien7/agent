import { expect, test } from "bun:test";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";

const PACKAGES = join(import.meta.dir, "..", "packages");
const PREFIX = "@rien7/agent-";

/** The workspace packages one is built on, or tested with, by name past the prefix. */
function uses(name: string): string[] {
  const dir = join(PACKAGES, name);
  const manifest = JSON.parse(readFileSync(join(dir, "package.json"), "utf8"));
  const out = new Set(
    ["dependencies", "devDependencies", "peerDependencies"].flatMap((k) =>
      Object.keys(manifest[k] ?? {}),
    ),
  );
  for (const part of ["src", "test"])
    for (const f of readdirSync(join(dir, part), { recursive: true })) {
      if (!String(f).endsWith(".ts")) continue;
      const text = readFileSync(join(dir, part, String(f)), "utf8");
      for (const m of text.matchAll(/from "(@rien7\/agent-[a-z]+)/g))
        out.add(m[1] as string);
    }
  return [...out]
    .filter((d) => d.startsWith(PREFIX))
    .map((d) => d.slice(PREFIX.length))
    .sort();
}

test("bridges are built on the inbox alone: an adapter needs no run and no kit", () => {
  expect(uses("agent-bridges")).toEqual(["inbox"]);
});

test("the inbox knows nothing of who runs it", () => {
  for (const above of ["bridges", "kit", "run"])
    expect(uses("agent-inbox")).not.toContain(above);
});
