import { Database } from "bun:sqlite";
import { afterAll, describe, expect, spyOn, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  open as openFile,
  readdir,
  readFile,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import type { Attribution } from "../src/core/index.ts";
import { openMemory } from "../src/space.ts";
import {
  createFsStore,
  type ExternalChange,
  type FsStoreOptions,
  type HistoryProblem,
} from "../src/store/fs-store.ts";
import { createMemoryStore } from "../src/store/memory-store.ts";
import { createPgStore } from "../src/store/pg-store.ts";
import { createSqliteStore } from "../src/store/sqlite-store.ts";
import { storeContract } from "../src/testkit/index.ts";

const secret = {
  key: "notes/a.md",
  content: "- the secret",
  base: 0,
  attribution: { kind: "turn", id: "t", author: "agent", at: "x" },
} as const;

test("sqlite: a clear leaves no row of the space, and other spaces theirs", async () => {
  const db = new Database(":memory:");
  const [a, b] = ["a", "b"].map((space) => createSqliteStore({ db, space }));
  for (const s of [a, b]) {
    await s?.write(secret);
    await s?.state?.set("cp", 1);
  }
  await a?.clear?.();
  const left = (space: string) =>
    ["doc", "revision", "line_meta", "state"].map(
      (t) =>
        db
          .query(`SELECT count(*) AS n FROM memory_${t} WHERE space = ?`)
          .get(space) as { n: number },
    );
  expect(left("a").map((r) => r.n)).toEqual([0, 0, 0, 0]);
  expect(left("b").map((r) => r.n)).toEqual([1, 1, 0, 1]);
  // Opened again, it still knows which versions are taken.
  const again = createSqliteStore({ db, space: "a" });
  expect(await again.write(secret)).toMatchObject({ doc: { version: 2 } });
});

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

  test("a clear leaves no row of the space, and other spaces theirs", async () => {
    const open = (space: string) =>
      createPgStore({ client: pg, space, prefix: "clr_" });
    for (const space of ["a", "b"]) {
      const s = await open(space);
      await s.write(secret);
      await s.state?.set("cp", 1);
    }
    await (await open("a")).clear?.();
    const left = async (space: string) => {
      const out: number[] = [];
      for (const t of ["doc", "revision", "line_meta", "state"]) {
        const r = await pg.query<{ n: number }>(
          `SELECT count(*)::int AS n FROM clr_${t} WHERE space = $1`,
          [space],
        );
        out.push(r.rows[0]?.n ?? -1);
      }
      return out;
    };
    expect(await left("a")).toEqual([0, 0, 0, 0]);
    expect(await left("b")).toEqual([1, 1, 0, 1]);
    expect(await (await open("a")).write(secret)).toMatchObject({
      doc: { version: 2 },
    });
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

  test("a clear leaves no file of its own with any of it, and touches no other", async () => {
    const d = await tmp();
    const [root, stateDir] = [join(d, "notes"), join(d, "state")];
    const options = {
      root,
      stateDir,
      include: (key: string) => key.endsWith(".md"),
    };
    const s = createFsStore(options);
    await s.write(secret);
    await s.write({ ...secret, key: "gone/b.md" });
    await s.write({ ...secret, key: "gone/b.md", content: null, base: 1 });
    await s.write({ ...secret, key: "gone/deep/c.md" });
    await s.state?.set("cp", "the secret");
    // Edited and made by hand, not seen by the store yet.
    await writeFile(join(root, secret.key), "- the secret, longer");
    await writeFile(join(root, "notes", "by-hand.md"), "the secret");
    // Left by a crash while writing.
    const leftover = ".01234567-89ab-cdef-0123-456789abcdef.tmp";
    for (const dir of [root, stateDir, join(root, "notes")])
      await writeFile(join(dir, leftover), "the secret");
    // Not documents: somebody else's.
    await writeFile(join(root, "notes", "photo.txt"), "other");
    await writeFile(join(stateDir, "other.json"), "other");

    await s.clear?.();
    const files = async (dir: string) =>
      (await readdir(dir, { recursive: true })).map(String).sort();
    expect(await files(root)).toEqual(["notes", join("notes", "photo.txt")]);
    expect(await files(stateDir)).toEqual(["index.json", "other.json"]);
    expect(await readFile(join(stateDir, "index.json"), "utf8")).toMatch(
      /^\{"docs":\{\},"moves":\d+,"floor":2\}$/,
    );
    const again = createFsStore(options);
    expect(await again.list()).toEqual([]);
    expect(await again.write(secret)).toMatchObject({ doc: { version: 3 } });
  });

  describe("lines edited outside the store", () => {
    const rig = async (options: Partial<FsStoreOptions> = {}) => {
      const d = await tmp();
      const root = join(d, "notes");
      const reopen = () =>
        createFsStore({ root, stateDir: join(d, "state"), ...options });
      const space = openMemory({ store: reopen() });
      const byHand = async (key: string, text: string | null) => {
        const path = join(root, key);
        if (text === null) return rm(path);
        await mkdir(dirname(path), { recursive: true });
        await writeFile(path, text);
      };
      const whose = async (key: string, of = space) =>
        Object.fromEntries(
          (await of.blame(key)).map((b) => [
            b.line.raw.replace(/^- /, ""),
            `${b.meta?.author} ${b.meta?.origin.id}`,
          ]),
        );
      return { d, reopen, space, byHand, whose };
    };
    const agent = (id: string): Attribution => ({
      kind: "turn",
      id,
      author: "agent",
      at: "2026-12-25T00:00:00.000Z",
    });

    test("what a person puts in a file is theirs and stays; the agent's lines around it are the agent's", async () => {
      const { space, byHand, whose, reopen } = await rig();
      await space.write("MEMORY.md", "- one\n- two", agent("t1"));
      await byHand("MEMORY.md", "- one\n- a person's\n- two");
      expect(await whose("MEMORY.md")).toEqual({
        one: "agent t1",
        "a person's": "owner external:MEMORY.md",
        two: "agent t1",
      });
      const refused = await space.write("MEMORY.md", "- one", agent("t2"));
      expect(refused).toMatchObject({
        ok: false,
        violations: [
          { kind: "owner_lines", lines: [{ text: "- a person's" }] },
        ],
      });
      const r = await space.write(
        "MEMORY.md",
        "- a person's\n- 3",
        agent("t2"),
      );
      expect(r.ok).toBe(true);
      // It is stored, not only worked out: another process reads the same.
      expect(await whose("MEMORY.md", openMemory({ store: reopen() }))).toEqual(
        {
          "a person's": "owner external:MEMORY.md",
          "3": "agent t2",
        },
      );
    });

    test("several files at once: each line is of the edit of its note, and one that moved keeps its writer", async () => {
      const { space, byHand, whose } = await rig();
      await space.write("notes/a.md", "- agent's\n- stays", agent("t1"));
      await byHand("notes/b.md", "- first");
      await byHand("notes/c.md", "- second");
      await space.load();
      await byHand("notes/b.md", null);
      await byHand("notes/a.md", "- stays\n- first");
      await byHand("notes/d.md", "- third");
      expect(await whose("notes/a.md")).toEqual({
        stays: "agent t1",
        first: "owner external:notes/b.md",
      });
      expect(await whose("notes/c.md")).toEqual({
        second: "owner external:notes/c.md",
      });
      expect(await whose("notes/d.md")).toEqual({
        third: "owner external:notes/d.md",
      });
      // In the note they moved it to, it is kept from then on.
      expect(
        await space.write("notes/a.md", "- stays", agent("t2")),
      ).toMatchObject({ reason: "guard" });
    });

    test("one the host says a turn made is the turn's; nobody's lines stay nobody's", async () => {
      let turn: string | null = "t7";
      const { space, byHand, whose } = await rig({
        external: () =>
          turn ? { kind: "turn", id: turn, author: "agent" } : null,
      });
      await byHand("notes/a.md", "- from its own file tools");
      expect(await whose("notes/a.md")).toEqual({
        "from its own file tools": "agent t7",
      });
      // Written straight to the store: no metadata.
      await space.store.write({ ...secret, key: "notes/b.md" });
      turn = null;
      await byHand("notes/b.md", "- the secret\n- a person's");
      expect(await whose("notes/b.md")).toEqual({
        "the secret": "system unattributed",
        "a person's": "owner external:notes/b.md",
      });
    });

    test("where the history is lost, lines there is metadata for were there before", async () => {
      const { d, space, byHand, whose } = await rig();
      await space.write("a.md", "- agent's", agent("t1"));
      await rm(join(d, "state", "history"), { recursive: true });
      await byHand("a.md", "- agent's\n- a person's");
      expect(await whose("a.md")).toEqual({
        "agent's": "agent t1",
        "a person's": "owner external:a.md",
      });
    });

    test("one made while a write is under way loses nothing", async () => {
      const { reopen, byHand, whose } = await rig();
      const store = reopen();
      let edited = false;
      const space = openMemory({
        store: {
          ...store,
          async commit(...args) {
            if (!edited) await byHand("notes/b.md", "- a person's");
            edited = true;
            return (store.commit as NonNullable<typeof store.commit>)(...args);
          },
        },
      });
      expect((await space.write("notes/a.md", "- mine", agent("t1"))).ok).toBe(
        true,
      );
      expect(await whose("notes/b.md", space)).toEqual({
        "a person's": "owner external:notes/b.md",
      });
      expect(await whose("notes/a.md", space)).toEqual({ mine: "agent t1" });
    });
  });

  test("a commit of which one file cannot be written leaves all as it was", async () => {
    const d = await tmp();
    const root = join(d, "notes");
    const s = createFsStore({ root, stateDir: join(d, "state") });
    await s.write(secret);
    const before = await s.revision?.();
    const { key: _, ...op } = secret;
    const long = `${"n".repeat(300)}.md`;
    expect(
      await s.commit?.([
        { ...op, key: secret.key, content: "other", base: 1 },
        { ...op, key: "notes/new.md" },
        { ...op, key: long },
      ]),
    ).toMatchObject({ ok: false, reason: "rejected" });
    // A directory is where the file should be: this one throws.
    await mkdir(join(root, "taken.md"));
    await expect(
      s.commit?.([
        { ...op, key: secret.key, content: "other", base: 1 },
        { ...op, key: "taken.md" },
      ]) as Promise<unknown>,
    ).rejects.toThrow();
    expect(await s.revision?.()).toBe(before as string);
    expect(await s.read(secret.key)).toMatchObject({
      version: 1,
      content: secret.content,
    });
    expect((await s.list()).map((x) => x.key)).toEqual([secret.key]);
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

  /** The history file of `a.md`, changed as a crash or a disk might. */
  const damage = async (
    o: Awaited<ReturnType<typeof open>>,
    change: (lines: string[]) => string,
  ) => {
    const path = join(o.stateDir, "history", "a.md.jsonl");
    const lines = (await readFile(path, "utf8")).trimEnd().split("\n");
    await writeFile(path, change(lines));
    return path;
  };

  test("a torn last line is skipped and told once; the next revision is a line of its own", async () => {
    const problems: HistoryProblem[] = [];
    const o = await open({
      onProblem: (p) => {
        problems.push(p);
        throw new Error("a reporter that fails changes nothing");
      },
    });
    for (const text of ["1", "2", "3"]) await o.put("a.md", text);
    const path = await damage(o, (l) => l.join("\n").slice(0, -20));
    expect(await o.versions("a.md")).toEqual([2, 1]);
    expect(await o.versions("a.md")).toEqual([2, 1]);
    const problem = { key: "a.md", path, line: 3, reason: "unparsable" };
    expect(problems).toEqual([problem as HistoryProblem]);
    // Nothing else of the document is touched.
    expect(await o.s.read("a.md")).toMatchObject({ version: 3, content: "3" });
    await o.put("a.md", "4");
    expect(await o.versions("a.md")).toEqual([4, 2, 1]);
    expect(problems.length).toBe(1);
    // A store opened later says so again, and one without a listener reads on.
    expect(await o.versions("a.md", o.reopen())).toEqual([4, 2, 1]);
    expect(problems.length).toBe(2);
    const quiet = createFsStore({ root: o.root, stateDir: o.stateDir });
    expect(await o.versions("a.md", quiet)).toEqual([4, 2, 1]);
  });

  test("a line is a revision only with everything one has", async () => {
    const problems: HistoryProblem[] = [];
    const o = await open({ onProblem: (p) => problems.push(p) });
    await o.put("a.md", "1");
    const lines = (l: string) => {
      const whole = JSON.parse(l);
      return Object.keys(whole).map((k) =>
        JSON.stringify({ ...whole, version: 2, [k]: undefined }),
      );
    };
    await damage(o, (l) => `${[...l, ...lines(l[0] as string)].join("\n")}\n`);
    expect(await o.versions("a.md")).toEqual([1]);
    expect(problems.map((p) => p.reason)).toEqual(
      Array(5).fill("not_a_revision"),
    );
  });

  test("a whole last line without its end is still a revision", async () => {
    const problems: HistoryProblem[] = [];
    const o = await open({ onProblem: (p) => problems.push(p) });
    for (const text of ["1", "2"]) await o.put("a.md", text);
    await damage(o, (l) => l.join("\n"));
    await o.put("a.md", "3");
    expect(await o.versions("a.md")).toEqual([3, 2, 1]);
    expect(problems).toEqual([]);
  });

  test("bad lines in the middle are skipped; a history with limits drops them when it is written", async () => {
    const problems: HistoryProblem[] = [];
    const o = await open({ onProblem: (p) => problems.push(p) });
    for (const text of ["1", "2", "3", "4"]) await o.put("a.md", text);
    const path = await damage(
      o,
      (l) =>
        `${l[0]}\n${"\0".repeat(30)}\n${l[2]}\nnull\n{"key":"a.md","version":9}\n${l[3]}\n`,
    );
    expect(await o.versions("a.md")).toEqual([4, 3, 1]);
    expect(problems.map((p) => [p.line, p.reason])).toEqual([
      [2, "unparsable"],
      [4, "not_a_revision"],
      [5, "not_a_revision"],
    ]);
    const limited = o.reopen({ history: { versions: 3 } });
    // The daily look and a write both read past them.
    await limited.list();
    const r = await limited.write({
      key: "a.md",
      content: "5",
      base: 4,
      attribution: by("w5"),
    });
    expect(r.ok).toBe(true);
    expect(await o.versions("a.md", limited)).toEqual([5, 4, 3]);
    expect((await readFile(path, "utf8")).split("\n").length).toBe(4);
  });

  test("content is synced before it takes its name, and the directory after", async () => {
    const o = await open();
    await o.put("a.md", "1");
    const ino = async (path: string) =>
      (await stat(path).catch(() => null))?.ino;
    const probe = await openFile(o.d, "r");
    const proto = Object.getPrototypeOf(probe) as typeof probe;
    await probe.close();
    const real = proto.sync;
    const note = join(o.root, "notes", "b.md");
    const synced: number[] = [];
    /** What the note's name pointed to when its content was synced. */
    const named: unknown[] = [];
    let fail = false;
    const spy = spyOn(proto, "sync").mockImplementation(async function (
      this: typeof probe,
    ) {
      const s = await this.stat();
      if (s.isDirectory() && fail) throw new Error("cannot sync a directory");
      if (s.isFile()) named.push((await ino(note)) === s.ino);
      synced.push(s.ino);
      await real.call(this);
    });
    try {
      await o.put("notes/b.md", "new");
      expect(named.every((x) => x === false)).toBe(true);
      const at = synced.indexOf((await ino(note)) as number);
      expect(at).toBeGreaterThanOrEqual(0);
      // Its directory, and the one that directory was made in.
      expect(synced.slice(at + 1, at + 3)).toEqual([
        (await ino(dirname(note))) as number,
        (await ino(o.root)) as number,
      ]);
      // Every file of the store: history and index too.
      for (const file of ["index.json", "history/notes%2Fb.md.jsonl"])
        expect(synced).toContain((await ino(join(o.stateDir, file))) as number);
      synced.length = 0;
      await o.put("notes/b.md", null);
      expect(synced[0]).toBe((await ino(dirname(note))) as number);
      // Where a directory cannot be synced, writes go on.
      fail = true;
      await o.put("notes/b.md", "again");
      expect((await o.s.read("notes/b.md"))?.content).toBe("again");
    } finally {
      spy.mockRestore();
    }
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
