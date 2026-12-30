import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import {
  mkdir,
  mkdtemp,
  readFile,
  rename,
  rm,
  stat,
  writeFile,
} from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import type { ContextScope } from "@rien7/agent-context/core";
import { createMemoryIndex } from "@rien7/agent-index";
import { invoke } from "@rien7/agent-tools";
import { type Attribution, lineId } from "../src/core/index.ts";
import { createFileView, createFsStore } from "../src/fs.ts";
import {
  createMemoryStore,
  createSqliteStore,
  type MemorySpace,
  type MemoryStore,
  memoryResolver,
  memorySource,
  memorySpaces,
  memoryTools,
  narrowSpace,
  openMemory,
} from "../src/index.ts";

const by = (
  id: string,
  author: Attribution["author"] = "agent",
): Attribution => ({
  kind: author === "owner" ? "owner" : "turn",
  id,
  author,
  at: "2026-12-25T00:00:00.000Z",
});
const id = (s: string) => lineId(s) as string;
const lines = (name: string, n = 20) =>
  Array.from(
    { length: n },
    (_, i) => `- ${name} line ${i} with enough words in it to be counted`,
  ).join("\n");

const backends: [string, () => MemoryStore][] = [
  ["memory", () => createMemoryStore()],
  [
    "sqlite",
    () => createSqliteStore({ db: new Database(":memory:"), space: "a" }),
  ],
];

const T0 = Date.parse("2026-12-26T00:00:00Z");
const OPEN = "notes/open/a.md";
const LOOK = "notes/look.md";
const SHUT = "notes/shut.md";

/** A space with notes on both sides of a view that reads `notes/open/` and `notes/look.md`, and writes the first. */
async function rig(store: MemoryStore = createMemoryStore()) {
  const space = openMemory({
    store,
    clock: () => new Date("2026-12-26T00:00:00Z"),
  });
  const put = async (key: string, text: string, a = by("setup")) => {
    const r = await space.write(key, text, a);
    if (!r.ok) throw new Error(JSON.stringify(r));
  };
  await put("MEMORY.md", "# Highlights\nzebra first");
  await put(OPEN, "# Open\nA plain line.\nThe other plain line.");
  await put(LOOK, "# Look\nOnly to be read.");
  await put(SHUT, "# Zebra\nThe zebra is secret.\nzebra again");
  const view = narrowSpace(space, {
    read: (k) => k.startsWith("notes/open/") || k === LOOK,
    write: (k) => k.startsWith("notes/open/") || k === SHUT,
  });
  return { space, view, put };
}

const call = async (
  on: MemorySpace,
  name: string,
  input: unknown,
  options: Parameters<typeof memoryTools>[1] = {},
) => {
  const tool = memoryTools(on, options).find((t) => t.name === name);
  if (!tool) throw new Error(`no tool ${name}`);
  return (await invoke(tool, input, { scope: { attribution: by("t") } }))
    .result;
};

for (const [name, open] of backends)
  describe(`a part of a space (${name})`, () => {
    test("what cannot be read is in nothing it gives", async () => {
      const { space, view, put } = await rig(open());
      await put(SHUT, "# Zebra\nThe zebra is secret.\nzebra more");
      const index = createMemoryIndex();
      const heard: unknown[] = [];
      view.watch((c) => heard.push(c));
      await put(SHUT, "# Zebra\nThe zebra is secret.\nzebra most");
      const { snapshot, docs } = await view.load();
      const all = [
        [...snapshot],
        [...docs],
        await view.store.list(),
        await view.store.read(SHUT),
        await view.store.history?.(SHUT, { limit: 9 }),
        await view.store.changes?.(null),
        await view.store.search?.("zebra", { limit: 9 }),
        [...(await view.meta())],
        await view.blame(SHUT),
        await view.catalog(),
        await view.findings({ shared: ["The zebra is secret."] }),
        await view.entryTokens(),
        heard,
        await memorySource(view).blocks({ conversation: "c" } as ContextScope),
        await memoryResolver(view).resolve(
          {
            kind: "memory:note",
            id: SHUT,
            text: `memory:note/${SHUT}`,
          } as never,
          { budget: 1000, scope: { conversation: "c" } } as never,
        ),
        await call(view, "memory_list", {}),
        await call(view, "memory_search", { q: "zebra" }),
        await call(view, "memory_search", { q: "zebra" }, { index }),
      ];
      const text = JSON.stringify(all);
      expect(text).toContain("A plain line.");
      expect(text.toLowerCase()).not.toContain("zebra");
      expect(text).not.toContain("shut");
      expect(text).not.toContain("MEMORY.md");
      expect(text).not.toContain(id("The zebra is secret."));
      expect([...snapshot.keys()].sort()).toEqual([LOOK, OPEN].sort());
      expect(heard).toEqual([]);
      // The space itself has them.
      expect((await space.load()).snapshot.size).toBe(4);
    });

    test("a refusal does not tell whether there is such a note", async () => {
      const { space, view } = await rig(open());
      const there = "notes/shut.md";
      const none = "notes/none.md";
      const both = async (tool: string, input: object) => {
        const of = async (key: string) =>
          JSON.stringify(await call(view, tool, { key, ...input })).replaceAll(
            key,
            "KEY",
          );
        const a = await of(there);
        expect(a).toContain('"ok":false');
        expect(await of(none)).toBe(a);
      };
      await both("memory_read", {});
      await both("memory_write", { content: "x" });
      await both("memory_write", { content: "x", version: 0 });
      await both("memory_edit", { old: "zebra", new: "x" });
      await both("memory_delete", {});
      await both("memory_delete", { version: 1 });
      expect((await space.store.read(there))?.version).toBe(1);
      expect(await space.store.read(none)).toBeNull();
    });

    test("one that may only be read is not written, whatever else is in the write", async () => {
      const { space, view } = await rig(open());
      const r = await view.apply(
        new Map([
          [OPEN, "# Open\nA plain line.\nThe other plain line.\nmore"],
          [LOOK, "changed"],
        ]),
        by("t"),
      );
      expect(r).toEqual({
        ok: false,
        reason: "rejected",
        detail: `${LOOK} cannot be written here`,
      });
      expect((await space.store.read(OPEN))?.version).toBe(1);
      expect((await space.store.read(LOOK))?.version).toBe(1);
    });

    test("a write is the space's: its versions, its lines, its watchers", async () => {
      const { space, view } = await rig(open());
      const other = narrowSpace(space, { read: () => true, write: () => true });
      const heard: string[] = [];
      space.watch((c) => heard.push(`space ${c.keys}`));
      other.watch((c) => heard.push(`other ${c.keys}`));
      view.watch((c) => heard.push(`view ${c.keys}`));
      const r = await view.write(
        OPEN,
        "# Open\nA plain line.\nThe other plain line.\nNew here.",
        by("t1"),
      );
      expect(r).toMatchObject({ ok: true, added: [id("New here.")] });
      expect(heard).toEqual([`space ${OPEN}`, `other ${OPEN}`, `view ${OPEN}`]);
      expect((await space.meta()).get(id("New here."))?.origin.id).toBe("t1");
      expect((await space.store.read(OPEN))?.version).toBe(2);
      // One based on what was there before is a conflict, on either side.
      const late = { bases: new Map([[OPEN, 1]]) };
      expect(await view.write(OPEN, "x", by("t2"), late)).toMatchObject({
        ok: false,
        reason: "conflict",
        current: { version: 2 },
      });
      // The lines of the rest are still whose they were.
      expect(
        (await space.meta()).get(id("The zebra is secret."))?.origin.id,
      ).toBe("setup");
    });

    test("writes at once through several parts all land", async () => {
      const { space } = await rig(open());
      const parts = ["x", "y", "z"].map((n) =>
        narrowSpace(space, {
          read: (k) => k === `notes/${n}.md`,
          write: () => true,
        }),
      );
      const all = await Promise.all(
        parts.map((p, i) =>
          p.write(`notes/${"xyz"[i]}.md`, `line of ${i}`, by(`p${i}`)),
        ),
      );
      expect(all.every((r) => r.ok)).toBe(true);
      const meta = await space.meta();
      expect(
        [0, 1, 2].map((i) => meta.get(id(`line of ${i}`))?.origin.id),
      ).toEqual(["p0", "p1", "p2"]);
    });

    test("the guard measures the part", async () => {
      const { space, view, put } = await rig(open());
      await put(OPEN, lines("open"));
      for (let i = 0; i < 5; i++) await put(`notes/big${i}.md`, lines(`b${i}`));
      // A sixth of all there is, and all of what is to be seen.
      expect(await view.write(OPEN, "gone", by("t"))).toMatchObject({
        ok: false,
        reason: "guard",
        violations: [{ kind: "mass_delete" }],
      });
      expect((await space.write(OPEN, "gone", by("t"))).ok).toBe(true);
    });

    test("a person's lines are kept in a part too", async () => {
      const { view, put } = await rig(open());
      await put(
        OPEN,
        "# Open\nA plain line.\nThe other plain line.\nMine.",
        by("o", "owner"),
      );
      expect(await view.write(OPEN, "# Open", by("t"))).toMatchObject({
        ok: false,
        violations: [{ kind: "owner_lines", lines: [{ path: OPEN }] }],
      });
      const mine = (await view.meta()).get(id("Mine."));
      expect(mine).toMatchObject({ author: "owner", notes: [OPEN] });
    });

    test("a search finds as many as were asked for, however many it leaves out", async () => {
      const { view, put } = await rig(open());
      await put("notes/big.md", lines("plain", 60));
      const hits = await view.store.search?.("plain", { limit: 2 });
      expect(hits?.map((h) => h.text)).toEqual([
        "A plain line.",
        "The other plain line.",
      ]);
      expect(await view.store.search?.("plain", { limit: 1 })).toHaveLength(1);
      expect(await view.store.search?.("nothing", { limit: 1 })).toEqual([]);
    });
  });

describe("a part of a space", () => {
  test("a note takes the entry note's place, and the space's own is not there", async () => {
    const { space } = await rig();
    const view = narrowSpace(space, {
      read: () => true,
      write: () => true,
      entry: OPEN,
    });
    const blocks = await memorySource(view).blocks({
      conversation: "c",
    } as ContextScope);
    expect(blocks[0]).toMatchObject({
      id: "memory.entry",
      ref: `memory:note/${OPEN}`,
    });
    expect(blocks[0]?.text).toContain("A plain line.");
    const { entries, strays } = await view.catalog();
    expect(entries.map((e) => e.path).sort()).toEqual([LOOK, SHUT].sort());
    expect(strays).toEqual([]);
    expect((await view.load()).snapshot.has("MEMORY.md")).toBe(false);
    expect((await call(view, "memory_read", { key: "MEMORY.md" })).ok).toBe(
      false,
    );
    expect(await view.write("MEMORY.md", "x", by("t"))).toMatchObject({
      reason: "rejected",
    });
    expect(await view.entryTokens()).toBeGreaterThan(0);
    // The space's own layout is as it was.
    expect(space.policy.layout.entry).toBe("MEMORY.md");
    // One that cannot be read is no entry note.
    const none = narrowSpace(space, {
      read: (k) => k === LOOK,
      write: () => true,
      entry: OPEN,
    });
    expect(
      (
        await memorySource(none).blocks({ conversation: "c" } as ContextScope)
      ).map((b) => b.id),
    ).toEqual(["memory.catalog"]);
  });

  test("a full space says there is no room, and not how many notes it has", async () => {
    const { space } = await rig();
    const small = openMemory({
      store: space.store,
      policy: { guard: { ...space.policy.guard, maxFiles: 4 } },
    });
    const view = narrowSpace(small, {
      read: (k) => k.startsWith("notes/open/"),
      write: () => true,
    });
    expect(await view.write("notes/open/b.md", "b", by("t"))).toEqual({
      ok: false,
      reason: "rejected",
      detail: "there is no room for another note",
    });
    // Over what was there it can still write.
    expect(
      (await view.write(OPEN, "# Open\nA plain line. And more.", by("t"))).ok,
    ).toBe(true);
  });

  test("who wrote a line that stands outside too is not told", async () => {
    const { space, view, put } = await rig();
    await put("notes/shut2.md", "Said in both.", by("elsewhere", "owner"));
    const text = "# Open\nA plain line.\nThe other plain line.\nSaid in both.";
    const r = await view.write(OPEN, text, by("t"));
    // To the part it is a new line, as any.
    expect(r).toMatchObject({ ok: true, added: [id("Said in both.")] });
    const m = (await view.meta()).get(id("Said in both."));
    // It was the part's own write that put it there.
    expect(m).toMatchObject({ author: "agent", origin: { id: "t" } });
    expect(JSON.stringify(m)).not.toContain("elsewhere");
    const back = await view.write(
      OPEN,
      "# Open\nA plain line.\nThe other plain line.",
      by("t"),
    );
    expect(back).toMatchObject({ ok: true, retired: [id("Said in both.")] });
    // The space keeps what it knew.
    expect((await space.meta()).get(id("Said in both."))).toMatchObject({
      author: "owner",
      origin: { id: "elsewhere" },
    });
  });

  test("a person's line in a note outside does not tell of it when a person writes it in the part", async () => {
    const { view, put } = await rig();
    await put("notes/shut2.md", "Said in both.", {
      ...by("elsewhere", "owner"),
      at: "2026-01-02T00:00:00.000Z",
      evidence: ["ref:shut"],
    } as Attribution);
    await view.write(OPEN, "# Open\nSaid in both.", by("here", "owner"));
    const m = (await view.meta()).get(id("Said in both."));
    expect(m).toMatchObject({
      author: "owner",
      origin: { id: "here" },
      notes: [OPEN],
    });
    const told = JSON.stringify([m, await view.blame(OPEN)]);
    expect(told).not.toMatch(/elsewhere|2026-01-02|ref:shut|shut2/);
    // Theirs in the part as well.
    expect(await view.write(OPEN, "# Open", by("t"))).toMatchObject({
      violations: [{ kind: "owner_lines" }],
    });
  });

  test("a line of the part's own stays its own when the copy outside goes", async () => {
    for (const author of ["agent", "owner"] as const) {
      const { view, put, space } = await rig();
      await put("notes/shut2.md", "Said in both.", by("elsewhere", author));
      await view.write(OPEN, "# Open\nSaid in both.", by("t"));
      const now = async () => (await view.meta()).get(id("Said in both."));
      const before = await now();
      expect(before).toMatchObject({ author: "agent", origin: { id: "t" } });
      await space.write("notes/shut2.md", null, by("o", "owner"));
      expect(await now()).toEqual(before as never);
    }
  });

  test("a line that was only outside, and is gone, does not bring its writer back", async () => {
    const { view, put, space } = await rig();
    await put("notes/shut2.md", "Said before.", by("elsewhere"));
    await space.write("notes/shut2.md", null, by("o", "owner"));
    await view.write(OPEN, "# Open\nSaid before.", by("t"));
    expect((await view.meta()).get(id("Said before."))).toMatchObject({
      author: "agent",
      origin: { id: "t" },
    });
  });

  test("what a line was made from, and what upkeep found of it, is not told", async () => {
    const { space, view, put } = await rig();
    const anchor = { at: "2026-01-02T00:00:00.000Z", timeZone: "UTC" };
    await put(
      "notes/shut2.md",
      "- the plan is to begin with the first of the four parts",
      { ...by("elsewhere"), anchors: [anchor] },
    );
    // Moved in and reworded at once: derived from the line outside.
    const text = "- the plan is to begin with the second of the four parts";
    await space.apply(
      new Map([
        ["notes/shut2.md", null],
        [OPEN, `# Open\n${text}`],
      ]),
      by("m"),
    );
    const whole = (await space.meta()).get(id(text));
    expect(whole?.anchors).toEqual([anchor]);
    expect(whole?.derivedFrom).toHaveLength(1);
    const confirmed = {
      ...(whole as NonNullable<typeof whole>),
      confirmedAt: "2026-01-03T00:00:00.000Z",
      verdict: "supported" as const,
    };
    await space.store.meta?.save([confirmed as never]);
    const m = (await view.meta()).get(id(text));
    expect(m).toEqual({
      lineId: id(text),
      origin: by("m"),
      author: "agent",
      anchors: [],
    });
  });

  test("a refusal does not tell that a person wrote the line in a note outside", async () => {
    const { view, put } = await rig();
    await put("notes/shut2.md", "Said in both.", by("elsewhere", "owner"));
    await view.write(OPEN, "# Open\nSaid in both.", by("t"));
    expect(await view.write(OPEN, "# Open", by("t"))).toMatchObject({
      ok: true,
    });
  });

  /** Metadata as it was stored before it said in which notes a line was put, or a person wrote it. */
  const asBefore = async (space: MemorySpace) => {
    const old = (await space.store.meta?.load()) ?? [];
    await space.store.meta?.save(old.map(({ notes: _, put: __, ...m }) => m));
  };

  test("a person's line from before is theirs in the part, whatever there is outside", async () => {
    const told: unknown[] = [];
    for (const outside of [false, true]) {
      const { space, view, put } = await rig(
        createMemoryStore({ clock: () => new Date(T0) }),
      );
      await put(OPEN, "# Open\nTheirs.", by("elsewhere", "owner"));
      if (outside) await put("notes/shut2.md", "Theirs.", by("s"));
      await asBefore(space);
      const now = async () => [
        (await view.meta()).get(id("Theirs.")),
        await view.write(OPEN, "# Open", by("t")),
      ];
      const first = await now();
      expect(first).toMatchObject([
        { author: "owner", origin: { id: "unattributed" }, notes: [OPEN] },
        { ok: false, violations: [{ kind: "owner_lines" }] },
      ]);
      // A copy, outside or in the part, changes neither.
      await put("notes/shut3.md", "Theirs.", by("s"));
      expect(await now()).toEqual(first);
      await view.write("notes/open/copy.md", "Theirs.", by("t"));
      expect(await now()).toEqual(first);
      // Nor is it moved away from where they wrote it.
      const moved = new Map<string, string | null>([
        [OPEN, "# Open"],
        ["notes/open/new.md", "Theirs."],
      ]);
      expect(await view.apply(moved, by("t"))).toMatchObject({ ok: false });
      told.push(first);
    }
    expect(told[0]).toEqual(told[1]);
  });

  test("a line put back in a note is by who put it back", async () => {
    const { space, view, put } = await rig();
    await put("notes/shut2.md", "It moves.", by("s"));
    await put(OPEN, "# Open\nIt moves.", by("first"));
    const who = async () => (await view.meta()).get(id("It moves."))?.origin.id;
    expect(await who()).toBe("first");
    await put(OPEN, "# Open");
    expect(await who()).toBeUndefined();
    await put(OPEN, "# Open\nIt moves.", by("second"));
    expect(await who()).toBe("second");
    // Also one that was in no note between.
    await put("notes/shut2.md", "x");
    await put(OPEN, "# Open");
    await put(OPEN, "# Open\nIt moves.", by("third"));
    expect(await who()).toBe("third");
    // The space has it from who wrote it first.
    expect((await space.meta()).get(id("It moves."))?.origin.id).toBe("s");
  });

  test("its store has no cursor that moves with the writes outside", async () => {
    const { space, view } = await rig();
    expect(space.store.changes).toBeDefined();
    expect(view.store.changes).toBeUndefined();
  });

  test("what one part writes is told to a session on another", async () => {
    const { space, view } = await rig();
    const look = narrowSpace(space, {
      read: (k) => k === OPEN,
      write: () => false,
    });
    const spaces = memorySpaces({
      spaces: () => [{ name: "shared", space: look }],
    });
    const scope = { conversation: "c", session: "s" } as ContextScope;
    await spaces.source.blocks(scope);
    const options = { spaces };
    await call(look, "memory_read", { key: OPEN, space: "shared" }, options);
    await view.write(
      OPEN,
      "# Open\nA plain line.\nThe other plain line.\nTold.",
      by("t"),
    );
    await view.write("notes/open/b.md", "zebra", by("t"));
    const text = JSON.stringify(await spaces.source.blocks(scope));
    expect(text).toContain("Told.");
    // A note this one cannot read is not even told as new.
    expect(text).not.toContain("open/b.md");
  });

  test("what may be read and written is asked at every call", async () => {
    const { space } = await rig();
    let on = false;
    const view = narrowSpace(space, { read: () => on, write: () => on });
    expect((await view.load()).snapshot.size).toBe(0);
    expect((await view.write(LOOK, "x", by("t"))).ok).toBe(false);
    on = true;
    expect((await view.load()).snapshot.size).toBe(4);
    expect((await view.write(LOOK, "# Look\nmore", by("t"))).ok).toBe(true);
  });

  test("a part of a part has what both have", async () => {
    const { space, view } = await rig();
    const inner = narrowSpace(view, {
      read: (k) => k !== LOOK,
      write: () => true,
    });
    expect([...(await inner.load()).snapshot.keys()]).toEqual([OPEN]);
    expect((await inner.write(SHUT, "x", by("t"))).ok).toBe(false);
    expect((await inner.write(LOOK, "x", by("t"))).ok).toBe(false);
    expect((await inner.write("notes/open/c.md", "c", by("t"))).ok).toBe(true);
    expect([OPEN, LOOK, SHUT].map((k) => inner.writable?.(k))).toEqual([
      true,
      false,
      false,
    ]);
    expect([space.part, view.part, inner.part]).toEqual([
      undefined,
      true,
      true,
    ]);
    expect((await space.load()).snapshot.get("notes/open/c.md")).toBe("c");
  });

  test("it has no way around: not by its store, its metadata, upkeep or an erasure", async () => {
    const { space, view } = await rig();
    expect(view.clear).toBeUndefined();
    const { store } = view;
    expect(store.commit).toBeUndefined();
    expect(store.clear).toBeUndefined();
    expect(store.meta).toBeUndefined();
    expect(store.state).toBeUndefined();
    const op = { key: OPEN, content: "x", base: 1, attribution: by("t") };
    expect(await store.write(op)).toMatchObject({ reason: "rejected" });
    const line = (await space.meta()).get(id("A plain line."));
    expect(
      await view.write(OPEN, "x", by("t"), {
        meta: new Map(line ? [[line.lineId, line]] : []),
      }),
    ).toMatchObject({ reason: "rejected" });
    for (const f of [
      () => view.checkpoint(),
      () => view.recover(),
      () => view.plan({ id: "j", trigger: "manual", evidence: [] }),
      () => view.stage({} as never),
      () => view.fail({} as never, "x"),
    ])
      await expect(f()).rejects.toThrow("whole space");
    expect(() =>
      narrowSpace({ ...space }, { read: () => true, write: () => true }),
    ).toThrow("not a space of openMemory");
  });
});

describe("notes changed by hand, as a part has them", () => {
  test("each line is of the change to the part's own note", async () => {
    const d = await mkdtemp(join(tmpdir(), "agent-memory-part-"));
    try {
      let at = T0;
      const store = createFsStore({
        root: join(d, "notes"),
        stateDir: join(d, "state"),
        clock: () => {
          at += 1000;
          return new Date(at);
        },
      });
      const space = openMemory({ store });
      const view = narrowSpace(space, {
        read: (k) => k.startsWith("open/"),
        write: () => true,
      });
      const edit = async (key: string, text: string) => {
        await mkdir(dirname(join(d, "notes", key)), { recursive: true });
        await writeFile(join(d, "notes", key), text);
      };
      const told = async () =>
        JSON.stringify([await view.blame("open/b.md"), await view.meta()]);
      // New in several files at once, on either side of it.
      await edit("a.md", "- new in all");
      await edit("open/b.md", "- new in all");
      await edit("z.md", "- new in all");
      expect(await told()).toContain('"id":"external:open/b.md"');
      expect(await told()).not.toMatch(/external:(a|z)\.md/);
      // One there was, put in several.
      await edit("y.md", "- there before");
      await space.load();
      await edit("a.md", "- new in all\n- there before");
      await edit("open/b.md", "- new in all\n- there before");
      const blame = await view.blame("open/b.md");
      expect(blame.map((b) => b.meta?.origin.id)).toEqual([
        "external:open/b.md",
        "external:open/b.md",
      ]);
      expect(await told()).not.toMatch(/external:[ayz]\.md/);
      expect(blame[1]?.meta?.origin.at).toBe(
        (await space.load()).docs.get("open/b.md")?.updatedAt as string,
      );
    } finally {
      await rm(d, { recursive: true, force: true });
    }
  });
});

describe("the files of a part", () => {
  const dirs: string[] = [];
  afterAll(async () => {
    for (const d of dirs) await rm(d, { recursive: true, force: true });
  });
  const files = async (space: MemorySpace) => {
    const dir = await mkdtemp(join(tmpdir(), "agent-memory-part-"));
    dirs.push(dir);
    const view = createFileView(space, dir);
    await view.materialize();
    return {
      view,
      text: (key: string) => readFile(join(dir, key), "utf8"),
      mode: async (key: string) => (await stat(join(dir, key))).mode & 0o777,
      /** As a tool does that writes beside and renames: read-only does not stop it. */
      replace: async (key: string, text: string) => {
        await writeFile(join(dir, "x.tmp"), text);
        await rename(join(dir, "x.tmp"), join(dir, key));
      },
      drop: (key: string) => rm(join(dir, key), { force: true }),
    };
  };

  test("a note that may only be read is a read-only file; a change to it is undone and told, and the rest goes through", async () => {
    const { space, view } = await rig();
    const f = await files(view);
    expect((await f.mode(LOOK)) & 0o222).toBe(0);
    expect((await f.mode(OPEN)) & 0o200).toBe(0o200);

    await f.replace(LOOK, "# Look\nChanged here.");
    await f.replace(OPEN, "# Open\nA plain line.\nMore.");
    await f.replace("notes/new.md", "Not to be made here.");
    expect(await f.view.capture(by("t"))).toEqual({
      ok: true,
      written: [OPEN],
      conflicts: [],
      strays: [],
      refused: [
        { key: LOOK, lost: "# Look\nChanged here." },
        { key: "notes/new.md", lost: "Not to be made here." },
      ],
    });
    expect((await space.load()).snapshot.get(OPEN)).toContain("More.");
    expect(await f.text(LOOK)).toBe("# Look\nOnly to be read.");
    expect((await f.mode(LOOK)) & 0o222).toBe(0);
    await expect(f.text("notes/new.md")).rejects.toThrow();
    // Told once.
    expect(await f.view.capture(by("t"))).toMatchObject({ refused: [] });

    await f.drop(LOOK);
    expect(await f.view.capture(by("t"))).toMatchObject({
      ok: true,
      refused: [{ key: LOOK, lost: null }],
    });
    expect(await f.text(LOOK)).toBe("# Look\nOnly to be read.");
  });

  test("it is told as well when the guard holds the rest", async () => {
    const { view, put } = await rig();
    await put(OPEN, lines("open"));
    const f = await files(view);
    await f.replace(LOOK, "Changed here.");
    await f.replace(OPEN, "");
    expect(await f.view.capture(by("t"))).toMatchObject({
      ok: false,
      reason: "guard",
      refused: [{ key: LOOK, lost: "Changed here." }],
    });
    expect(await f.text(LOOK)).toBe("# Look\nOnly to be read.");
    expect(await f.text(OPEN)).toBe("");
  });

  test("a file follows what may be written, and what others write in a note that may not", async () => {
    const { space, put } = await rig();
    let on = false;
    const f = await files(
      narrowSpace(space, { read: (k) => k === LOOK, write: () => on }),
    );
    await put(LOOK, "# Look\nChanged outside.");
    expect(await f.view.refresh()).toEqual({ updated: [LOOK] });
    expect(await f.text(LOOK)).toBe("# Look\nChanged outside.");
    expect((await f.mode(LOOK)) & 0o222).toBe(0);
    on = true;
    expect(await f.view.refresh()).toEqual({ updated: [] });
    expect((await f.mode(LOOK)) & 0o200).toBe(0o200);
    await f.replace(LOOK, "# Look\nChanged here.");
    expect(await f.view.capture(by("t"))).toMatchObject({
      written: [LOOK],
      refused: [],
    });
    on = false;
    await f.view.refresh();
    expect((await f.mode(LOOK)) & 0o222).toBe(0);
  });

  test("files a view before this one made read-only are replaced and removed where the system does neither to such a file", async () => {
    const dir = await mkdtemp(join(tmpdir(), "agent-memory-part-"));
    dirs.push(dir);
    // In a process of its own: it puts such a system in place of this one.
    const p = Bun.spawn(
      [process.execPath, join(import.meta.dir, "read-only-files.ts"), dir],
      { stdout: "pipe", stderr: "pipe" },
    );
    const [out, err] = await Promise.all([
      new Response(p.stdout).text(),
      new Response(p.stderr).text(),
    ]);
    expect({ code: await p.exited, err }).toEqual({ code: 0, err: "" });
    expect(JSON.parse(out)).toEqual({ files: { "notes/a.md": "two" } });
  });
});
