import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readdir,
  readFile,
  rm,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import type { Attribution } from "../src/core/index.ts";
import {
  createFsStore,
  type ExternalChange,
  type FsStoreOptions,
} from "../src/store/fs-store.ts";
import { createMemoryStore } from "../src/store/memory-store.ts";
import { createPgStore } from "../src/store/pg-store.ts";
import { createSqliteStore } from "../src/store/sqlite-store.ts";
import { storeContract } from "../src/testkit/index.ts";

describe("memory store", () => storeContract(test, () => createMemoryStore()));
describe("sqlite store", () =>
  storeContract(test, () =>
    createSqliteStore({ db: new Database(":memory:"), space: "agent-1" }),
  ));

// Awaited before any test: starting one takes seconds, which would count
// against the first test's timeout.
const pg = await PGlite.create();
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

  const by = (id: string): Attribution => ({
    kind: "turn",
    id,
    author: "agent",
    at: "2026-12-25T00:00:00.000Z",
  });
  const DAY = 24 * 60 * 60_000;
  /** A store over a fresh directory, with a clock to move. */
  const open = async (options: Partial<FsStoreOptions> = {}) => {
    const d = await tmp();
    const clock = { now: Date.parse("2026-12-25T00:00:00.000Z") };
    const root = join(d, "notes");
    const stateDir = join(d, "state");
    const reopen = (more: Partial<FsStoreOptions> = {}) =>
      createFsStore({
        root,
        stateDir,
        clock: () => new Date(clock.now),
        ...options,
        ...more,
      });
    const s = reopen();
    const put = async (key: string, content: string | null, at?: string) => {
      const base = (await s.read(key))?.version ?? 0;
      const r = await s.write({
        key,
        content,
        base,
        attribution: by(`w${base + 1}`),
        ...(at ? { at } : {}),
      });
      expect(r.ok).toBe(true);
    };
    const versions = async (key: string, store = s) =>
      ((await store.history?.(key, { limit: 100 })) ?? []).map(
        (r) => r.version,
      );
    return { s, d, root, stateDir, clock, reopen, put, versions };
  };

  test("a name too long for a bookkeeping file has versions like any other", async () => {
    const o = await open();
    // As long as a file name may be, with keys that differ only at the end.
    const long = (end: string) => `notes/${"长".repeat(83)}${end}.md`;
    const [a, b] = [long("a"), long("b")];
    await mkdir(join(o.root, "notes"), { recursive: true });
    await writeFile(join(o.root, a), "by hand");
    await o.put("short.md", "x");
    await o.put(a, "a2");
    await o.put(b, "b1");
    await o.put(a, null);
    expect(await o.versions(a)).toEqual([3, 2, 1]);
    expect(await o.versions(b)).toEqual([1]);
    expect(await o.versions(a, o.reopen())).toEqual([3, 2, 1]);
    expect((await o.s.history?.(b, { limit: 1 }))?.[0]?.key).toBe(b);
    const files = await readdir(join(o.stateDir, "history"));
    expect(files).toHaveLength(3);
    expect(files).toContain("short.md.jsonl");
    for (const f of files) expect(f.length).toBeLessThanOrEqual(255);
    // A state name goes the same way.
    await o.s.state?.set("名".repeat(60), 1);
    expect(await o.s.state?.get("名".repeat(60))).toBe(1);
  });

  test("history files written by earlier versions are found again", async () => {
    const o = await open();
    const key = "notes/人 a.md";
    await o.put(key, "v1");
    expect(await readdir(join(o.stateDir, "history"))).toEqual([
      `${encodeURIComponent(key)}.jsonl`,
    ]);
  });

  test("a key no file can have is refused, and nothing else fails", async () => {
    const o = await open();
    const r = await o.s.write({
      key: `${"x".repeat(300)}.md`,
      content: "x",
      base: 0,
      attribution: by("t"),
    });
    expect(r).toMatchObject({ ok: false, reason: "rejected" });
    await o.put("a.md", "a");
    expect((await o.s.list()).map((d) => d.key)).toEqual(["a.md"]);
    expect(await readdir(o.root)).toEqual(["a.md"]);
  });

  test("keeps the newest versions when told how many", async () => {
    const o = await open({ history: { versions: 2 } });
    for (const text of ["1", "2", "3"]) await o.put("a.md", text);
    expect(await o.versions("a.md")).toEqual([3, 2]);
    await o.put("a.md", null);
    expect(await o.versions("a.md")).toEqual([4, 3]);
    expect((await o.s.read("a.md"))?.version).toBe(4);
  });

  test("days count from when a version was replaced, also when nothing is written", async () => {
    const o = await open({ history: { days: 30 } });
    await o.put("a.md", "written long ago");
    o.clock.now += 300 * DAY;
    await o.put("a.md", null);
    expect(await o.versions("a.md")).toEqual([2, 1]);
    o.clock.now += 29 * DAY;
    await o.s.list();
    expect(await o.versions("a.md")).toEqual([2, 1]);
    o.clock.now += 2 * DAY;
    await o.s.list();
    expect(await o.versions("a.md")).toEqual([2]);
  });

  test("an imported time does not age what it replaces", async () => {
    const o = await open({ history: { days: 30 } });
    await o.put("a.md", "here first");
    await o.put("a.md", "imported", "2020-01-01T00:00:00Z");
    expect(await o.versions("a.md")).toEqual([2, 1]);
    const [newest] = (await o.s.history?.("a.md", { limit: 1 })) ?? [];
    expect(newest).toEqual({
      key: "a.md",
      version: 2,
      at: "2020-01-01T00:00:00.000Z",
      attribution: by("w2"),
      content: "imported",
    });
  });

  test("limits that say nothing sensible are refused", () => {
    for (const history of [{ versions: 0 }, { versions: 1.5 }, { days: 0 }])
      expect(() =>
        createFsStore({ root: "/nowhere", stateDir: "/nowhere", history }),
      ).toThrow("history");
  });

  test("an external change carries what the host says made it", async () => {
    let turn: string | null = "t7";
    const seen: ExternalChange[] = [];
    const o = await open({
      externalAuthor: "system",
      external: async (change) => {
        seen.push(change);
        if (turn === "fails") throw new Error("host");
        return turn
          ? {
              kind: "turn",
              id: turn,
              author: "agent",
              evidence: ["m:1"],
              ...(turn === "old" ? { at: "2020-01-01T00:00:00Z" } : {}),
            }
          : null;
      },
    });
    const file = join(o.root, "a.md");
    await mkdir(o.root, { recursive: true });
    await writeFile(file, "1");
    await o.s.list();
    turn = "old";
    await writeFile(file, "2");
    await o.s.list();
    turn = null;
    await writeFile(file, "3");
    await o.s.list();
    turn = "fails";
    await rm(file);
    await o.s.list();
    const h = (await o.s.history?.("a.md", { limit: 9 })) ?? [];
    expect(h.map((r) => [r.attribution.id, r.attribution.author])).toEqual([
      ["external:a.md", "system"],
      ["external:a.md", "system"],
      ["old", "agent"],
      ["t7", "agent"],
    ]);
    expect(h[3]?.attribution).toEqual({
      ...by("t7"),
      evidence: ["m:1"],
    });
    expect(h[2]?.at).toBe("2020-01-01T00:00:00.000Z");
    expect(h[2]?.attribution.at).toBe("2020-01-01T00:00:00.000Z");
    expect(seen.map((c) => c.content)).toEqual(["1", "2", "3", null]);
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
