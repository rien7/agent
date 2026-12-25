import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { createFsStore } from "../src/store/fs-store.ts";
import { createMemoryStore } from "../src/store/memory-store.ts";
import { createPgStore } from "../src/store/pg-store.ts";
import { createSqliteStore } from "../src/store/sqlite-store.ts";
import { storeContract } from "../src/testkit/index.ts";

describe("memory store", () => storeContract(test, () => createMemoryStore()));
describe("sqlite store", () =>
  storeContract(test, () =>
    createSqliteStore({ db: new Database(":memory:"), space: "agent-1" }),
  ));

const pg = new PGlite();
afterAll(() => pg.close());
let pgN = 0;
describe("pg store", () => {
  storeContract(test, () =>
    createPgStore({ client: pg, space: "agent-1", prefix: `m${pgN++}_` }),
  );

  test("spaces and prefixes are isolated; tables survive a reopen", async () => {
    const at = "2026-12-25T00:00:00.000Z";
    const attribution = { kind: "turn", id: "t", author: "agent", at } as const;
    const a = await createPgStore({ client: pg, space: "a", prefix: "iso_" });
    const b = await createPgStore({ client: pg, space: "b", prefix: "iso_" });
    await a.write({ key: "MEMORY.md", content: "x", base: 0, attribution });
    expect(await b.list()).toEqual([]);
    const again = await createPgStore({
      client: pg,
      space: "a",
      prefix: "iso_",
    });
    expect((await again.read("MEMORY.md"))?.content).toBe("x");
    expect((await again.changes?.(null))?.cursor).toBe("1");
  });

  test("concurrent writes on one base: exactly one wins", async () => {
    const s = await createPgStore({ client: pg, space: "c", prefix: "conc_" });
    const attribution = {
      kind: "turn",
      id: "t",
      author: "agent",
      at: "2026-12-25T00:00:00.000Z",
    } as const;
    const results = await Promise.all(
      ["a", "b", "c"].map((content) =>
        s.write({ key: "k.md", content, base: 0, attribution }),
      ),
    );
    expect(results.filter((r) => r.ok).length).toBe(1);
    expect((await s.read("k.md"))?.version).toBe(1);
  });

  test("rejects unsafe prefixes", async () => {
    expect(
      createPgStore({ client: pg, space: "x", prefix: "a;drop" }),
    ).rejects.toThrow("invalid prefix");
  });
});

const dirs: string[] = [];
const tmp = async () => {
  const d = await mkdtemp(join(tmpdir(), "agent-memory-"));
  dirs.push(d);
  return d;
};
describe("fs store", () => {
  storeContract(test, async () => {
    const d = await tmp();
    return createFsStore({
      root: join(d, "notes"),
      stateDir: join(d, "state"),
    });
  });

  test("edits made outside the store become revisions", async () => {
    const d = await tmp();
    const s = createFsStore({
      root: join(d, "notes"),
      stateDir: join(d, "state"),
    });
    await s.write({
      key: "MEMORY.md",
      content: "v1",
      base: 0,
      attribution: { kind: "turn", id: "t1", author: "agent", at: "x" },
    });
    await writeFile(join(d, "notes", "MEMORY.md"), "v2 by hand");
    const doc = await s.read("MEMORY.md");
    expect([doc?.version, doc?.content]).toEqual([2, "v2 by hand"]);
    const h = await s.history?.("MEMORY.md", { limit: 1 });
    expect(h?.[0]?.attribution).toMatchObject({
      author: "owner",
      id: "external:MEMORY.md",
    });
    await rm(join(d, "notes", "MEMORY.md"));
    expect((await s.read("MEMORY.md"))?.deleted).toBe(true);
    expect(await readFile(join(d, "state", "index.json"), "utf8")).toContain(
      "MEMORY.md",
    );
  });

  test("keys cannot escape the root", async () => {
    const d = await tmp();
    const s = createFsStore({
      root: join(d, "notes"),
      stateDir: join(d, "state"),
    });
    for (const key of ["../x.md", "/abs.md", "a//b.md", "a/./b.md"]) {
      const r = await s.write({
        key,
        content: "x",
        base: 0,
        attribution: { kind: "turn", id: "t", author: "agent", at: "x" },
      });
      expect(r.ok).toBe(false);
    }
  });
});

afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});
