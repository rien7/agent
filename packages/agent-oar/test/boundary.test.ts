import { expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

const PACKAGES = join(import.meta.dir, "..", "..");

/** Every file under `dir` (sources, tests, the manifest), skipping installs. */
async function files(dir: string): Promise<string[]> {
  const out: string[] = [];
  for (const e of await readdir(dir, { withFileTypes: true })) {
    if (e.name === "node_modules") continue;
    const p = join(dir, e.name);
    if (e.isDirectory()) out.push(...(await files(p)));
    else if (/\.(ts|json)$/.test(e.name)) out.push(p);
  }
  return out;
}

test("oar is one adapter: no other package names it", async () => {
  const found: string[] = [];
  for (const e of await readdir(PACKAGES, { withFileTypes: true })) {
    if (!e.isDirectory() || e.name === "agent-oar") continue;
    for (const f of await files(join(PACKAGES, e.name)))
      if ((await readFile(f, "utf8")).includes("@botiverse/oar"))
        found.push(f.slice(PACKAGES.length + 1));
  }
  expect(found).toEqual([]);
});
