/**
 * Several writers of one space at once: each line keeps who wrote it, and two
 * writes of one note are still a conflict.
 */
import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { invoke } from "@rien7/agent-tools";
import {
  type Attribution,
  defaultGuardPolicy,
  lineId,
} from "../src/core/index.ts";
import { createFsStore } from "../src/fs.ts";
import {
  createMemoryStore,
  createPgStore,
  createSqliteStore,
  type MemorySpace,
  type MemoryStore,
  memoryDefaults,
  memorySpaces,
  memoryTools,
  openMemory,
} from "../src/index.ts";

// Awaited before any test: starting one takes seconds, which would count
// against the first test's timeout.
const pglite = await PGlite.create();
afterAll(() => pglite.close());
let pgN = 0;
const dirs: string[] = [];
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

const by = (id: string, kind: Attribution["kind"] = "turn"): Attribution => ({
  kind,
  id,
  author: kind === "owner" ? "owner" : "agent",
  at: "2026-12-25T00:00:00.000Z",
});
const id = (s: string) => lineId(s) as string;
const origins = async (space: MemorySpace) =>
  Object.fromEntries(
    (
      await Promise.all(
        [...(await space.load()).snapshot.keys()].map((k) => space.blame(k)),
      )
    )
      .flat()
      .map((b) => [b.line.raw.replace(/^- /, ""), b.meta?.origin.id]),
  );

/** The store as another process has it: nothing shared with the first but what is stored. */
const elsewhere = (store: MemoryStore): MemoryStore => ({ ...store });

/** `store`, with something done just before its first commit, or its first `times`. */
const overtaken = (
  store: MemoryStore,
  first: () => Promise<unknown>,
  times = 1,
): MemoryStore => ({
  ...store,
  async commit(...args) {
    if (times-- > 0) await first();
    if (!store.commit) throw new Error("no commit");
    return store.commit(...args);
  },
});

const backends: [string, () => Promise<MemoryStore>][] = [
  ["memory", async () => createMemoryStore()],
  [
    "sqlite",
    async () => createSqliteStore({ db: new Database(":memory:"), space: "a" }),
  ],
  [
    "pg",
    async () =>
      createPgStore({ client: pglite, space: "a", prefix: `c${pgN++}_` }),
  ],
  [
    "fs (no commit)",
    async () => {
      const d = await mkdtemp(join(tmpdir(), "agent-memory-concurrent-"));
      dirs.push(d);
      return createFsStore({
        root: join(d, "notes"),
        stateDir: join(d, "state"),
      });
    },
  ],
];

for (const [name, make] of backends) {
  describe(`writers at once on ${name}`, () => {
    test("different notes: all land, and every line keeps who wrote it", async () => {
      const store = await make();
      // One of them through a space object of its own.
      const [one, two] = [openMemory({ store }), openMemory({ store })];
      await one.write("MEMORY.md", "- from the start", by("t0", "owner"));
      const results = await Promise.all([
        one.write("notes/a.md", "- line a", by("ta")),
        two.write("notes/b.md", "- line b", by("tb", "owner")),
        one.write("notes/c.md", "- line c", by("tc")),
        two.write("notes/d.md", "- line d", by("td")),
      ]);
      expect(results.map((r) => r.ok)).toEqual([true, true, true, true]);
      expect(await origins(one)).toEqual({
        "from the start": "t0",
        "line a": "ta",
        "line b": "tb",
        "line c": "tc",
        "line d": "td",
      });
      // So what a person wrote meanwhile is kept from the agents.
      expect(await one.write("notes/b.md", "- other", by("t9"))).toMatchObject({
        ok: false,
        reason: "guard",
      });
    });

    test("one note: the first lands, the others conflict, with or without a base", async () => {
      const space = openMemory({ store: await make() });
      await space.write("notes/a.md", "- one", by("t0"));
      const bases = new Map([["notes/a.md", 1]]);
      const [first, second, third] = await Promise.all([
        space.write("notes/a.md", "- one\n- two", by("t1")),
        space.write("notes/a.md", "- one\n- three", by("t2")),
        space.write("notes/a.md", "- one\n- four", by("t3"), { bases }),
      ]);
      expect(first.ok).toBe(true);
      for (const r of [second, third])
        expect(r).toMatchObject({
          ok: false,
          reason: "conflict",
          key: "notes/a.md",
          current: { version: 2 },
        });
      expect(await origins(space)).toEqual({ one: "t0", two: "t1" });
    });

    test("a write on an old version is a conflict, whatever the guard would say of it", async () => {
      const space = openMemory({ store: await make() });
      await space.write("notes/a.md", "- one", by("t0"));
      await space.write("notes/a.md", "- one\n- a person's", by("o", "owner"));
      expect(
        await space.write("notes/a.md", "- one\n- two", by("t1"), {
          bases: new Map([["notes/a.md", 1]]),
        }),
      ).toMatchObject({
        ok: false,
        reason: "conflict",
        current: { version: 2 },
      });
    });

    test("what others write while a job runs keeps its metadata; the job's findings land", async () => {
      const space = openMemory({ store: await make() });
      await space.write("MEMORY.md", "- a fact\n- to reword", by("t0"));
      for (const edits of [false, true]) {
        const job = await space.plan({
          id: `j${edits}`,
          trigger: "daily",
          evidence: [
            {
              ref: "r",
              conversation: "c",
              seq: edits ? 2 : 1,
              author: "owner",
              at: "2026-12-24T00:00:00Z",
              timeZone: "UTC",
              text: "x",
            },
          ],
        });
        if (!job) throw new Error("expected a job");
        const stage = await space.stage(job);
        const n = edits ? 2 : 1;
        await space.write(
          `notes/${n}.md`,
          `- person ${n}`,
          by(`o${n}`, "owner"),
        );
        if (edits) stage.files.set("MEMORY.md", "- a fact\n- to reword it");
        const r = await stage.finish({
          attribution: by(job.id, "job"),
          report: { confirmed: ["L1"] },
        });
        expect(r.outcome).toBe("applied");
      }
      const meta = await space.meta();
      expect(meta.get(id("person 1"))?.origin.id).toBe("o1");
      expect(meta.get(id("person 2"))?.origin.id).toBe("o2");
      expect(meta.get(id("to reword it"))).toMatchObject({
        origin: { id: "jtrue", evidence: ["r"] },
        derivedFrom: [id("to reword")],
      });
      const checked = [...meta.values()].filter((m) => m.verdict);
      expect(checked.length).toBeGreaterThan(0);
      for (const m of checked)
        expect(m).toMatchObject({ verdict: "verified", author: "agent" });
    });

    test("the tools of two sessions on a shared space", async () => {
      const shared = openMemory({ store: await make() });
      const session = (who: string) => {
        const own = openMemory({ store: createMemoryStore() });
        const tools = memoryTools(own, {
          spaces: memorySpaces({
            spaces: () => [{ name: "shared", space: shared }],
          }),
        });
        return async (call: string, args: Record<string, unknown>) => {
          const tool = tools.find((t) => t.name === `memory_${call}`);
          if (!tool) throw new Error(call);
          const input = { space: "shared", ...args };
          const scope = { attribution: by(who) };
          return (await invoke(tool as never, input, { scope })).result;
        };
      };
      const [a, b] = [session("a"), session("b")];
      const all = await Promise.all([
        a("write", { key: "notes/a.md", content: "- by a" }),
        b("write", { key: "notes/b.md", content: "- by b" }),
      ]);
      expect(all.map((r) => r.ok)).toEqual([true, true]);
      expect(await origins(shared)).toEqual({ "by a": "a", "by b": "b" });
      const both = await Promise.all([
        a("edit", { key: "notes/a.md", old: "by a", new: "by a, longer" }),
        b("edit", { key: "notes/a.md", old: "by a", new: "by b now" }),
      ]);
      expect(both.map((r) => r.ok).sort()).toEqual([false, true]);
      expect(both.find((r) => !r.ok)).toMatchObject({
        error: { code: "conflict" },
      });
    });
  });
}

for (const [name, make] of backends.filter(([n]) => !n.startsWith("fs"))) {
  describe(`writers in several processes on ${name}`, () => {
    test("one that is overtaken is worked out again from what is there", async () => {
      const store = await make();
      const other = openMemory({ store: elsewhere(store) });
      const space = openMemory({
        store: overtaken(store, () =>
          other.apply(
            new Map([
              ["notes/b.md", "- line b\n- moves"],
              ["MEMORY.md", null],
            ]),
            by("tb"),
          ),
        ),
      });
      await other.write("MEMORY.md", "- moves", by("t0"));
      expect(
        await space.write("notes/a.md", "- line a", by("ta")),
      ).toMatchObject({ ok: true, added: [id("line a")] });
      expect(await origins(other)).toEqual({
        "line a": "ta",
        "line b": "tb",
        moves: "t0",
      });
    });

    test("many at once lose nothing", async () => {
      const store = await make();
      const spaces = Array.from({ length: 6 }, () =>
        openMemory({ store: elsewhere(store) }),
      );
      const results = await Promise.all(
        spaces.map((s, i) =>
          s.write(`notes/${i}.md`, `- line ${i}`, by(`t${i}`)),
        ),
      );
      expect(results.every((r) => r.ok)).toBe(true);
      expect(await origins(openMemory({ store }))).toEqual(
        Object.fromEntries(spaces.map((_, i) => [`line ${i}`, `t${i}`])),
      );
    });

    test("overtaken on the same note, it is a conflict and not a write over it", async () => {
      const store = await make();
      const other = openMemory({ store: elsewhere(store) });
      const space = openMemory({
        store: overtaken(store, () =>
          other.write("notes/a.md", "- theirs", by("o", "owner")),
        ),
      });
      expect(await space.write("notes/a.md", "- mine", by("t"))).toMatchObject({
        ok: false,
        reason: "conflict",
        key: "notes/a.md",
        current: { version: 1 },
      });
      expect(await origins(other)).toEqual({ theirs: "o" });
    });

    test("overtaken every time, it gives up and nothing lands", async () => {
      const store = await make();
      const other = openMemory({ store: elsewhere(store) });
      let n = 0;
      const space = openMemory({
        store: overtaken(
          store,
          () => other.write("notes/b.md", `- line ${n++}`, by("tb")),
          Number.POSITIVE_INFINITY,
        ),
      });
      expect(await space.write("notes/a.md", "- mine", by("t"))).toMatchObject({
        ok: false,
        reason: "rejected",
      });
      expect(n).toBe(memoryDefaults.apply.attempts);
      expect(await store.read("notes/a.md")).toBeNull();
    });
  });
}

test("a store with commit and no revision still takes one process's writers in turn", async () => {
  const { revision: _, ...store } = createMemoryStore();
  const space = openMemory({ store });
  await Promise.all([
    space.write("notes/a.md", "- line a", by("ta")),
    space.write("notes/b.md", "- line b", by("tb")),
  ]);
  expect(await origins(space)).toEqual({ "line a": "ta", "line b": "tb" });
});

test("a write that throws holds up none after it", async () => {
  const store = createMemoryStore();
  let fail = true;
  const space = openMemory({
    store: {
      ...store,
      async list() {
        if (fail) {
          fail = false;
          throw new Error("disk");
        }
        return store.list();
      },
    },
  });
  const first = space.write("notes/a.md", "- a", by("t"));
  const second = first.catch(() => space.write("notes/a.md", "- a", by("t")));
  await expect(first).rejects.toThrow("disk");
  expect((await second).ok).toBe(true);
});

test("metadata given for some lines leaves the others theirs", async () => {
  const space = openMemory({ store: createMemoryStore() });
  await space.write("notes/a.md", "- one", by("t0"));
  await space.write("notes/b.md", "- two", by("t1"), {
    meta: new Map([
      [
        id("two"),
        {
          lineId: id("two"),
          origin: by("given"),
          author: "agent",
          anchors: [],
        },
      ],
    ]),
  });
  expect(await origins(space)).toEqual({ one: "t0", two: "given" });
});

test("a space whose policy names a note lets that one be written over whole", async () => {
  const space = openMemory({
    store: createMemoryStore(),
    policy: {
      guard: { ...defaultGuardPolicy, massDeleteExempt: ["notes/status.md"] },
    },
  });
  const text = (tag: string) =>
    Array.from(
      { length: 20 },
      (_, i) => `- ${tag} ${i}: ${String.fromCharCode(97 + i).repeat(30)}`,
    ).join("\n");
  await space.write("notes/status.md", text("status"), by("t0"));
  await space.write("notes/a.md", text("fact"), by("t0"));
  expect((await space.write("notes/status.md", "- done", by("t1"))).ok).toBe(
    true,
  );
  expect(await space.write("notes/a.md", "- gone", by("t1"))).toMatchObject({
    ok: false,
    violations: [{ kind: "mass_delete" }],
  });
});
