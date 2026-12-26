import { expect, test } from "bun:test";
import { readdir, readFile } from "node:fs/promises";
import { join } from "node:path";

const ROOT = join(import.meta.dir, "..");

/** Each runtime's SDK, and the one package (its adapter) that may name it. */
const RUNTIMES: Record<string, string> = {
  "@botiverse/oar": "packages/agent-oar",
  "@earendil-works/pi-": "packages/agent-pi",
};

/** Every source, test and manifest under `dir`, skipping installs. */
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

test("a runtime is one adapter: only its adapter package names it", async () => {
  const found: string[] = [];
  for (const top of ["packages"]) {
    for (const e of await readdir(join(ROOT, top), { withFileTypes: true })) {
      if (!e.isDirectory()) continue;
      const pkg = `${top}/${e.name}`;
      for (const f of await files(join(ROOT, pkg))) {
        const text = await readFile(f, "utf8");
        for (const [sdk, owner] of Object.entries(RUNTIMES))
          if (owner !== pkg && text.includes(sdk))
            found.push(`${f.slice(ROOT.length + 1)}: ${sdk}`);
      }
    }
  }
  expect(found).toEqual([]);
});
