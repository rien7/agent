/**
 * Conformance suite every MemoryStore backend must pass. Framework-free:
 * pass your runner's `test` function (bun:test, vitest, node:test all fit).
 *
 *   storeContract((name, fn) => test(name, fn), () => createMyStore());
 *
 * Optional capabilities are tested only when the member is present.
 */

import type { Attribution, LineMeta } from "../core/lineage.ts";
import type { MemoryStore } from "../store/types.ts";

type Register = (name: string, fn: () => Promise<void>) => void;

const attr = (id: string): Attribution => ({
  kind: "turn",
  id,
  author: "agent",
  at: "2026-12-25T00:00:00.000Z",
});

function eq(actual: unknown, expected: unknown, what: string): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${what}: expected ${e}, got ${a}`);
}
function ok(cond: unknown, what: string): void {
  if (!cond) throw new Error(what);
}

export function storeContract(
  register: Register,
  make: () => Promise<MemoryStore> | MemoryStore,
): void {
  register("create, read and list", async () => {
    const s = await make();
    eq(await s.read("MEMORY.md"), null, "unknown key");
    const r = await s.write({
      key: "MEMORY.md",
      content: "- 一条",
      base: 0,
      attribution: attr("t1"),
    });
    ok(r.ok, "create succeeds");
    const doc = await s.read("MEMORY.md");
    eq(
      [doc?.version, doc?.deleted, doc?.content, doc?.size],
      [1, false, "- 一条", 4],
      "read after create",
    );
    ok(
      typeof doc?.updatedAt === "string" && doc.updatedAt !== "",
      "updatedAt set",
    );
    await s.write({
      key: "notes/a.md",
      content: "a",
      base: 0,
      attribution: attr("t1"),
    });
    eq(
      (await s.list()).map((d) => d.key),
      ["MEMORY.md", "notes/a.md"],
      "list sorted by key",
    );
  });

  register("writes are compare-and-swap on the version", async () => {
    const s = await make();
    await s.write({
      key: "k.md",
      content: "v1",
      base: 0,
      attribution: attr("t1"),
    });
    const stale = await s.write({
      key: "k.md",
      content: "x",
      base: 0,
      attribution: attr("t2"),
    });
    ok(
      !stale.ok && stale.reason === "conflict" && stale.current?.version === 1,
      "stale base conflicts",
    );
    const next = await s.write({
      key: "k.md",
      content: "v2",
      base: 1,
      attribution: attr("t2"),
    });
    ok(next.ok && next.doc.version === 2, "matching base writes");
    eq((await s.read("k.md"))?.content, "v2", "content updated");
  });

  register("deletion is soft and restorable", async () => {
    const s = await make();
    const none = await s.write({
      key: "k.md",
      content: null,
      base: 0,
      attribution: attr("t1"),
    });
    ok(!none.ok && none.reason === "rejected", "deleting nothing is rejected");
    await s.write({
      key: "k.md",
      content: "v1",
      base: 0,
      attribution: attr("t1"),
    });
    const del = await s.write({
      key: "k.md",
      content: null,
      base: 1,
      attribution: attr("t2"),
    });
    ok(
      del.ok && del.doc.version === 2 && del.doc.deleted,
      "delete bumps the version",
    );
    const doc = await s.read("k.md");
    eq(
      [doc?.deleted, doc?.content, doc?.size],
      [true, "", 0],
      "deleted doc reads as deleted",
    );
    eq(
      (await s.list()).map((d) => [d.key, d.deleted]),
      [["k.md", true]],
      "list keeps deleted docs",
    );
    const back = await s.write({
      key: "k.md",
      content: "v1",
      base: 2,
      attribution: attr("t3"),
    });
    ok(
      back.ok && back.doc.version === 3 && !back.doc.deleted,
      "restore by writing on the deleted version",
    );
  });

  register(
    "history keeps every revision with its attribution, newest first",
    async () => {
      const s = await make();
      if (!s.history) return;
      await s.write({
        key: "k.md",
        content: "v1",
        base: 0,
        attribution: attr("t1"),
      });
      await s.write({
        key: "k.md",
        content: null,
        base: 1,
        attribution: attr("t2"),
      });
      const h = await s.history("k.md", { limit: 10 });
      eq(
        h.map((r) => [r.version, r.content, r.attribution.id]),
        [
          [2, null, "t2"],
          [1, "v1", "t1"],
        ],
        "revisions",
      );
      eq((await s.history("k.md", { limit: 1 })).length, 1, "limit");
    },
  );

  register("an import keeps the time its content was written", async () => {
    const s = await make();
    const written = "2020-03-01T08:00:00+08:00";
    const at = "2020-03-01T00:00:00.000Z";
    const r = await s.write({
      key: "k.md",
      content: "old",
      base: 0,
      attribution: attr("import"),
      at: written,
    });
    ok(r.ok && r.doc.updatedAt === at, "the write answers with it");
    eq((await s.read("k.md"))?.updatedAt, at, "the document has it");
    eq((await s.list())[0]?.updatedAt, at, "the list has it");
    if (s.history)
      eq(
        (await s.history("k.md", { limit: 1 }))[0]?.at,
        at,
        "the revision too",
      );
    const bad = await s.write({
      key: "k.md",
      content: "x",
      base: 1,
      attribution: attr("import"),
      at: "yesterday",
    });
    ok(!bad.ok && bad.reason === "rejected", "not a time: rejected");
    const next = await s.write({
      key: "k.md",
      content: "new",
      base: 1,
      attribution: attr("t2"),
    });
    ok(
      next.ok && next.doc.version === 2 && next.doc.updatedAt > at,
      "the next write is of now",
    );
    if (!s.commit) return;
    await s.commit([
      {
        key: "b.md",
        content: "b",
        base: 0,
        attribution: attr("import"),
        at: written,
      },
    ]);
    eq((await s.read("b.md"))?.updatedAt, at, "in a commit too");
  });

  register("commit applies all or nothing, with line metadata", async () => {
    const s = await make();
    if (!s.commit) return;
    await s.write({
      key: "a.md",
      content: "a1",
      base: 0,
      attribution: attr("t1"),
    });
    const bad = await s.commit([
      { key: "b.md", content: "b1", base: 0, attribution: attr("j") },
      { key: "a.md", content: "a2", base: 0, attribution: attr("j") },
    ]);
    ok(
      !bad.ok && bad.reason === "conflict" && bad.key === "a.md",
      "conflict reported",
    );
    eq(await s.read("b.md"), null, "nothing applied on conflict");
    const meta: LineMeta[] = [
      { lineId: "x", origin: attr("j"), author: "agent", anchors: [] },
    ];
    const good = await s.commit(
      [
        { key: "b.md", content: "b1", base: 0, attribution: attr("j") },
        { key: "a.md", content: "a2", base: 1, attribution: attr("j") },
      ],
      meta,
    );
    ok(good.ok && good.docs.length === 2, "commit applies");
    eq((await s.read("a.md"))?.content, "a2", "applied content");
    if (s.meta)
      eq(
        (await s.meta.load()).map((m) => m.lineId),
        ["x"],
        "meta saved with commit",
      );
  });

  register("a commit at a revision the store has left is stale", async () => {
    const s = await make();
    if (!s.revision || !s.commit) return;
    const meta: LineMeta[] = [
      { lineId: "x", origin: attr("j"), author: "agent", anchors: [] },
    ];
    const op = (key: string) => ({
      key,
      content: key,
      base: 0,
      attribution: attr("j"),
    });
    const seen = new Set([await s.revision()]);
    const moved = async (what: string) => {
      const now = (await s.revision?.()) as string;
      ok(!seen.has(now), `${what} moves the revision`);
      seen.add(now);
      return now;
    };
    const start = [...seen][0] as string;
    eq(await s.revision(), start, "reading does not move it");
    await s.write(op("a.md"));
    const afterWrite = await moved("a write");
    eq(
      await s.commit([op("b.md")], meta, { revision: start }),
      { ok: false, reason: "stale" },
      "a commit from before the write",
    );
    // Stale comes first: what the ops were worked out from is gone.
    eq(
      await s.commit([op("a.md")], meta, { revision: start }),
      { ok: false, reason: "stale" },
      "also when it would conflict",
    );
    eq(await s.read("b.md"), null, "no document of it applied");
    if (s.meta) eq(await s.meta.load(), [], "nor its metadata");
    ok(
      (await s.commit([op("b.md")], meta, { revision: afterWrite })).ok,
      "at the current revision it applies",
    );
    const afterCommit = await moved("a commit");
    ok(
      (await s.commit([], [], { revision: afterCommit })).ok,
      "metadata alone can be committed",
    );
    await moved("a commit of metadata alone");
    if (!s.meta) return;
    eq(await s.meta.load(), [], "which replaces what was there");
    await s.meta.save(meta);
    await moved("saving metadata");
  });

  register(
    "clear erases everything, and what was read before never fits what comes after",
    async () => {
      const s = await make();
      if (!s.clear) return;
      await s.clear();
      const op = (key: string, content: string | null, base: number) => ({
        key,
        content,
        base,
        attribution: attr("t1"),
      });
      await s.write(op("notes/a.md", "a1", 0));
      await s.write(op("notes/a.md", "a2", 1));
      await s.write(op("notes/a.md", "a3", 2));
      await s.write(op("b.md", "b1", 0));
      await s.write(op("b.md", null, 1));
      await s.meta?.save([
        { lineId: "x", origin: attr("j"), author: "agent", anchors: [] },
      ]);
      await s.state?.set("cp", { a: 1 });
      const cursor = (await s.changes?.(null))?.cursor;
      const revision = await s.revision?.();
      await s.clear();

      eq(await s.list(), [], "nothing is listed, deleted ones neither");
      eq(await s.read("notes/a.md"), null, "a document as if it never was");
      if (s.history)
        for (const key of ["notes/a.md", "b.md"])
          eq(await s.history(key, { limit: 10 }), [], `no revision of ${key}`);
      if (s.search) eq(await s.search("a", { limit: 10 }), [], "no hits");
      if (s.meta) eq(await s.meta.load(), [], "no line metadata");
      if (s.state) eq(await s.state.get("cp"), undefined, "no state");
      if (s.changes) {
        eq(
          (await s.changes(null)).changes,
          [],
          "no changes from the beginning",
        );
        eq((await s.changes(cursor ?? null)).changes, [], "nor since a cursor");
      }
      if (s.revision)
        ok((await s.revision()) !== revision, "it moves the revision");

      const stale = await s.write(op("notes/a.md", "late", 3));
      ok(
        !stale.ok && stale.reason === "conflict" && stale.current === null,
        "a base from before conflicts",
      );
      const versions: number[] = [];
      for (const key of ["notes/a.md", "c.md"]) {
        const r = await s.write(op(key, "new", 0));
        ok(r.ok, `${key} is created with base 0`);
        if (r.ok) versions.push(r.doc.version);
      }
      eq(versions, [4, 4], "versions go on above all there were");
      if (s.changes)
        eq(
          (await s.changes(cursor ?? null)).changes.map((d) => d.key),
          ["notes/a.md", "c.md"],
          "an old cursor finds what came after",
        );
      if (s.history)
        eq(
          (await s.history("notes/a.md", { limit: 10 })).map((r) => r.version),
          [4],
          "its history starts there",
        );
      await s.clear();
      await s.clear();
      const again = await s.write(op("c.md", "c", 0));
      ok(again.ok && again.doc.version === 5, "a second clear forgets none");
    },
  );

  register("changes since a cursor", async () => {
    const s = await make();
    if (!s.changes) return;
    const start = await s.changes(null);
    eq(start.changes, [], "empty store");
    await s.write({
      key: "a.md",
      content: "a",
      base: 0,
      attribution: attr("t1"),
    });
    await s.write({
      key: "b.md",
      content: "b",
      base: 0,
      attribution: attr("t1"),
    });
    const first = await s.changes(start.cursor);
    eq(
      first.changes.map((d) => d.key),
      ["a.md", "b.md"],
      "both changed",
    );
    await s.write({
      key: "a.md",
      content: "a2",
      base: 1,
      attribution: attr("t2"),
    });
    const second = await s.changes(first.cursor);
    eq(
      second.changes.map((d) => [d.key, d.version]),
      [["a.md", 2]],
      "only the new change",
    );
    eq((await s.changes(second.cursor)).changes, [], "nothing new");
  });

  register("search over live docs", async () => {
    const s = await make();
    if (!s.search) return;
    await s.write({
      key: "a.md",
      content: "- 住在杭州\n- 喜欢跑步",
      base: 0,
      attribution: attr("t1"),
    });
    await s.write({
      key: "b.md",
      content: "杭州的朋友",
      base: 0,
      attribution: attr("t1"),
    });
    await s.write({
      key: "b.md",
      content: null,
      base: 1,
      attribution: attr("t2"),
    });
    eq(
      await s.search("杭州", { limit: 10 }),
      [{ key: "a.md", line: 0, text: "- 住在杭州" }],
      "hits",
    );
  });

  register("line metadata and state round-trip", async () => {
    const s = await make();
    if (s.meta) {
      const meta: LineMeta[] = [
        {
          lineId: "a",
          origin: attr("t1"),
          author: "owner",
          anchors: [{ at: "2026-12-01T00:00:00Z", timeZone: "UTC" }],
        },
      ];
      await s.meta.save(meta);
      eq(await s.meta.load(), meta, "meta");
    }
    if (s.state) {
      eq(await s.state.get("cp"), undefined, "missing state");
      await s.state.set("cp", { cursors: { a: 1 } });
      eq(await s.state.get("cp"), { cursors: { a: 1 } }, "state");
    }
  });
}
