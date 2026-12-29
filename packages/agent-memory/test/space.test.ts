import { Database } from "bun:sqlite";
import { afterAll, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import { createMemoryIndex, createSqliteIndex } from "@rien7/agent-index";
import { createPgIndex } from "@rien7/agent-index/pg";
import { invoke } from "@rien7/agent-tools";
import { type Attribution, lineId } from "../src/core/index.ts";
import { createFileView, createFsStore } from "../src/fs.ts";
import {
  createMemoryStore,
  createPgStore,
  createSqliteStore,
  type MemoryStore,
  type MemoryTool,
  memoryCorpus,
  memoryTools,
  openMemory,
  stageTools,
} from "../src/index.ts";

// Awaited before any test: starting one takes seconds, which would count
// against the first test's timeout.
const pglite = await PGlite.create();
afterAll(() => pglite.close());
let pgN = 0;
const dirs: string[] = [];
const tmp = async () => {
  const d = await mkdtemp(join(tmpdir(), "agent-memory-space-"));
  dirs.push(d);
  return d;
};
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});

const turn = (
  id: string,
  author: Attribution["author"] = "agent",
): Attribution => ({
  kind: author === "owner" ? "owner" : "turn",
  id,
  author,
  at: "2026-12-25T00:00:00.000Z",
  evidence: [`agent:message/${id}`],
});
const id = (s: string) => lineId(s) as string;
const facts = Array.from(
  { length: 20 },
  (_, i) => `- 第${i}条长期事实，内容足够长以便计数，再加一些文字凑够长度`,
).join("\n");

const backends: [string, () => Promise<MemoryStore>][] = [
  ["memory", async () => createMemoryStore()],
  [
    "sqlite",
    async () => createSqliteStore({ db: new Database(":memory:"), space: "a" }),
  ],
  [
    "pg",
    async () =>
      createPgStore({ client: pglite, space: "a", prefix: `s${pgN++}_` }),
  ],
  [
    "fs (no commit)",
    async () => {
      const d = await tmp();
      return createFsStore({
        root: join(d, "notes"),
        stateDir: join(d, "state"),
      });
    },
  ],
];

for (const [name, make] of backends) {
  describe(`space on ${name}`, () => {
    test("writes carry provenance; rewrites keep it", async () => {
      const space = openMemory({ store: await make() });
      expect(
        (await space.write("MEMORY.md", "- 住在杭州\n- 喜欢跑步", turn("t1")))
          .ok,
      ).toBe(true);
      expect(
        (
          await space.write(
            "MEMORY.md",
            "* 喜欢跑步。\n* 住在杭州\n- 新事实",
            turn("t2"),
          )
        ).ok,
      ).toBe(true);
      const meta = await space.meta();
      expect(meta.get(id("住在杭州"))?.origin.id).toBe("t1");
      expect(meta.get(id("新事实"))?.origin.id).toBe("t2");
      const blame = await space.blame("MEMORY.md");
      expect(blame.map((b) => b.meta?.origin.id)).toEqual(["t1", "t1", "t2"]);
    });

    test("the guard holds a mass delete and nothing lands", async () => {
      const space = openMemory({ store: await make() });
      await space.write("notes/a.md", facts, turn("t1"));
      const r = await space.write(
        "notes/a.md",
        facts.split("\n").slice(0, 10).join("\n"),
        turn("t2"),
      );
      expect(r.ok).toBe(false);
      if (!r.ok) expect(r.reason).toBe("guard");
      expect((await space.load()).snapshot.get("notes/a.md")).toBe(facts);
    });

    test("deleting and restoring a line keeps its original provenance", async () => {
      const space = openMemory({ store: await make() });
      await space.write("notes/a.md", "- 住在杭州\n- 另一条事实", turn("t1"));
      await space.write("notes/a.md", "- 另一条事实", turn("t2"));
      await space.write("notes/a.md", "- 另一条事实\n- 住在杭州", turn("t3"));
      expect((await space.meta()).get(id("住在杭州"))?.origin.id).toBe("t1");
    });

    test("an upkeep job: staged edits, report, commit and checkpoint", async () => {
      const space = openMemory({
        store: await make(),
        policy: { timeZone: "Asia/Shanghai" },
      });
      await space.write(
        "MEMORY.md",
        "- 住在杭州西湖区\n- 喜欢跑步",
        turn("t1"),
      );
      const evidence = [
        {
          ref: "agent:message/c-1",
          conversation: "c",
          seq: 1,
          author: "owner" as const,
          at: "2026-12-24T00:00:00Z",
          timeZone: "Asia/Shanghai",
          text: "我搬到滨江区了",
        },
      ];
      const job = await space.plan({ id: "j1", trigger: "daily", evidence });
      if (!job) throw new Error("expected a job");
      const stage = await space.stage(job);
      expect((await space.checkpoint()).running?.jobId).toBe("j1");
      const tools = stageTools(stage);
      const edit = tools.find((t) => t.name === "memory_edit");
      const jobAttr: Attribution = {
        kind: "job",
        id: "j1",
        author: "system",
        at: "2026-12-25T00:00:00.000Z",
      };
      expect(
        await callTool(
          edit,
          { key: "MEMORY.md", old: "住在杭州西湖区", new: "住在杭州滨江区" },
          jobAttr,
        ),
      ).toMatchObject({ ok: true });
      expect((await space.load()).snapshot.get("MEMORY.md")).toContain(
        "西湖区",
      );
      const keep = job.verify.find((v) => v.text.includes("跑步"))
        ?.handle as string;
      const { outcome, verdict } = await stage.finish({
        attribution: jobAttr,
        report: { confirmed: [keep] },
      });
      expect(outcome).toBe("applied");
      expect(verdict.stats).toMatchObject({ edited: 1, confirmed: 1 });
      expect((await space.load()).snapshot.get("MEMORY.md")).toBe(
        "- 住在杭州滨江区\n- 喜欢跑步",
      );
      const meta = await space.meta();
      expect(meta.get(id("住在杭州滨江区"))?.origin.evidence).toEqual([
        "agent:message/c-1",
      ]);
      expect(meta.get(id("喜欢跑步"))?.verdict).toBe("verified");
      const cp = await space.checkpoint();
      expect([cp.running, cp.cursors.c, cp.runs.daily?.outcome]).toEqual([
        null,
        1,
        "applied",
      ]);
    });

    test("a job that only confirms still saves metadata", async () => {
      const space = openMemory({ store: await make() });
      await space.write("MEMORY.md", "- 住在杭州", turn("t1"));
      const job = await space.plan({
        id: "j",
        trigger: "manual",
        evidence: [],
      });
      if (!job) throw new Error("expected a job");
      const stage = await space.stage(job);
      const r = await stage.finish({
        attribution: { kind: "job", id: "j", author: "system", at: "x" },
        report: { confirmed: ["L1"] },
      });
      expect(r.outcome).toBe("applied");
      expect((await space.meta()).get(id("住在杭州"))?.verdict).toBe(
        "verified",
      );
    });

    test("a job cannot change owner lines; the failure keeps the cursors", async () => {
      const space = openMemory({
        store: await make(),
        policy: {
          guard: {
            massDeleteRatio: 0.3,
            massDeleteMinChars: 0,
            extensions: [".md"],
            maxFiles: 50,
            maxFileBytes: 1e6,
            editedThreshold: 0.5,
          },
        },
      });
      await space.write(
        "MEMORY.md",
        "- 主人写的第一行内容",
        turn("o", "owner"),
      );
      await space.write(
        "MEMORY.md",
        "- 主人写的第一行内容\n- agent 的事实一\n- agent 的事实二\n- agent 的事实三",
        turn("t1"),
      );
      const ev = [
        {
          ref: "r",
          conversation: "c",
          seq: 3,
          author: "owner" as const,
          at: "2026-12-24T00:00:00Z",
          timeZone: "UTC",
          text: "x",
        },
      ];
      const job = await space.plan({ id: "j", trigger: "daily", evidence: ev });
      if (!job) throw new Error("expected a job");
      const stage = await space.stage(job);
      stage.files.set(
        "MEMORY.md",
        "- agent 的事实一\n- agent 的事实二\n- agent 的事实三",
      );
      const r = await stage.finish({
        attribution: { kind: "job", id: "j", author: "system", at: "x" },
      });
      expect(r.outcome).toBe("failed");
      expect(r.verdict.violations.map((v) => v.kind)).toContain("owner_lines");
      expect((await space.checkpoint()).cursors).toEqual({});
    });

    test("a turn cannot change what a person wrote, and is told why; the person can", async () => {
      const space = openMemory({ store: await make() });
      const mine = "- 对外的消息先给我看";
      await space.write("MEMORY.md", mine, turn("o1", "owner"));
      const tool = (n: string) =>
        memoryTools(space).find((t) => t.name === `memory_${n}`);
      expect(
        await callTool(
          tool("write"),
          { key: "MEMORY.md", content: `${mine}\n- 新的事实` },
          turn("t1"),
        ),
      ).toMatchObject({ ok: true });
      for (const [name, input] of [
        ["edit", { key: "MEMORY.md", old: "先给我看", new: "不用给我看" }],
        ["write", { key: "MEMORY.md", content: "- 新的事实" }],
        ["delete", { key: "MEMORY.md" }],
      ] as const) {
        const r = await callTool(tool(name), input, turn("t2"));
        expect(r).toMatchObject({
          ok: false,
          error: {
            code: "denied",
            retry: "never",
            details: { reason: "owner_lines" },
          },
        });
        if (!r.ok) {
          expect(r.error.message).toContain(`MEMORY.md: "${mine}"`);
          expect(r.error.message).toContain("a person wrote");
        }
      }
      expect((await space.load()).snapshot.get("MEMORY.md")).toBe(
        `${mine}\n- 新的事实`,
      );
      expect(
        (await space.write("MEMORY.md", "- 新的事实", turn("o2", "owner"))).ok,
      ).toBe(true);
      // Taken out by the person and put back by a turn, it is the turn's.
      await space.write("MEMORY.md", `- 新的事实\n${mine}`, turn("t3"));
      expect((await space.meta()).get(id("对外的消息先给我看"))?.author).toBe(
        "agent",
      );
      expect(
        (await space.write("MEMORY.md", "- 新的事实", turn("t4"))).ok,
      ).toBe(true);
    });

    test("recover marks an interrupted job as failed", async () => {
      const space = openMemory({ store: await make() });
      await space.write("MEMORY.md", "- x 事实", turn("t1"));
      const job = await space.plan({
        id: "j",
        trigger: "manual",
        evidence: [],
      });
      if (!job) throw new Error("expected a job");
      await space.stage(job);
      const cp = await space.recover();
      expect(cp.runs.manual).toMatchObject({
        outcome: "failed",
        reason: "interrupted",
      });
    });
  });
}

const callTool = async (
  tool: MemoryTool | undefined,
  args: Record<string, unknown>,
  attribution: Attribution,
) => {
  if (!tool) throw new Error("no such tool");
  return (await invoke(tool, args, { scope: { attribution } })).result;
};

describe("tool view facts", () => {
  test("each call tells its key, version, hits or why it failed, never the text", async () => {
    const space = openMemory({ store: createMemoryStore() });
    const tools = new Map(memoryTools(space).map((t) => [t.name, t]));
    const facts = async (name: string, args: Record<string, unknown>) => {
      let got: unknown;
      const tool = tools.get(name);
      if (!tool) throw new Error(name);
      await invoke(tool, args, {
        scope: { attribution: turn("t1") },
        onEvent: (e) => {
          if (e.kind === "ended") got = e.facts;
        },
      });
      return got;
    };
    expect(
      await facts("memory_write", { key: "MEMORY.md", content: "- tea\n" }),
    ).toEqual({ key: "MEMORY.md", version: 1 });
    expect(await facts("memory_read", { key: "MEMORY.md" })).toEqual({
      key: "MEMORY.md",
      version: 1,
    });
    expect(
      await facts("memory_write", {
        key: "MEMORY.md",
        content: "x",
        version: 0,
      }),
    ).toEqual({ key: "MEMORY.md", current: 1 });
    expect(
      await facts("memory_edit", { key: "MEMORY.md", old: "coffee", new: "x" }),
    ).toEqual({ key: "MEMORY.md", reason: "old_not_found" });
    expect(await facts("memory_list", {})).toEqual({ count: 1 });
    expect(await facts("memory_search", { q: "tea" })).toEqual({
      hits: 1,
      keys: ["MEMORY.md"],
    });
    expect(await facts("memory_read", { key: "notes/none.md" })).toEqual({
      key: "notes/none.md",
    });
  });
});

describe("tool view", () => {
  test("list, read, write with versions, edit, delete, search", async () => {
    const space = openMemory({ store: createMemoryStore() });
    const tools = new Map(memoryTools(space).map((t) => [t.name, t]));
    const call = (name: string, args: Record<string, unknown>) =>
      callTool(tools.get(name), args, turn("t1"));
    expect([...tools.keys()]).toEqual([
      "memory_list",
      "memory_read",
      "memory_write",
      "memory_edit",
      "memory_delete",
      "memory_search",
    ]);
    expect(
      await call("memory_write", {
        key: "MEMORY.md",
        content: "- 住在杭州",
        version: 0,
      }),
    ).toEqual({ ok: true, value: { key: "MEMORY.md", version: 1 } });
    expect(
      await call("memory_write", {
        key: "MEMORY.md",
        content: "x",
        version: 0,
      }),
    ).toMatchObject({ ok: false, error: { code: "conflict" } });
    expect(
      await call("memory_write", { key: "draft.txt", content: "x" }),
    ).toMatchObject({
      ok: false,
      error: { code: "invalid_input", details: { reason: "outside_layout" } },
    });
    expect(
      await call("memory_edit", { key: "MEMORY.md", old: "杭州", new: "上海" }),
    ).toMatchObject({ ok: true });
    expect(
      await call("memory_edit", { key: "MEMORY.md", old: "北京", new: "x" }),
    ).toMatchObject({
      ok: false,
      error: { details: { reason: "old_not_found" } },
    });
    expect(await call("memory_read", { key: "MEMORY.md" })).toMatchObject({
      ok: true,
      value: { content: "- 住在上海", version: 2 },
    });
    expect(await call("memory_search", { q: "上海" })).toMatchObject({
      ok: true,
      value: [{ key: "MEMORY.md", line: 0 }],
    });
    expect(await call("memory_list", {})).toEqual({
      ok: true,
      value: ["MEMORY.md"],
    });
    expect(await call("memory_delete", { key: "MEMORY.md" })).toMatchObject({
      ok: true,
    });
    expect(await call("memory_read", { key: "MEMORY.md" })).toMatchObject({
      ok: false,
      error: { code: "not_found" },
    });
  });

  test("edit needs a unique match unless all", async () => {
    const space = openMemory({ store: createMemoryStore() });
    const edit = memoryTools(space).find((t) => t.name === "memory_edit");
    await space.write("notes/a.md", "a a", turn("t1"));
    expect(
      await callTool(
        edit,
        { key: "notes/a.md", old: "a", new: "b" },
        turn("t2"),
      ),
    ).toMatchObject({
      error: {
        code: "conflict",
        details: { reason: "old_not_unique", count: 2 },
      },
    });
    expect(
      await callTool(
        edit,
        { key: "notes/a.md", old: "a", new: "$&b", all: true },
        turn("t2"),
      ),
    ).toMatchObject({ ok: true });
    expect((await space.load()).snapshot.get("notes/a.md")).toBe("$&b $&b");
  });
});

describe("indexed search", () => {
  test("memoryTools with an index: synced on search, filtered, attributed", async () => {
    for (const index of [
      createMemoryIndex(),
      createSqliteIndex({ db: new Database(":memory:") }),
      await createPgIndex({ client: pglite, prefix: "ix_" }),
    ]) {
      const space = openMemory({ store: createMemoryStore() });
      const search = memoryTools(space, { index }).find(
        (t) => t.name === "memory_search",
      );
      const q = async (text: string) =>
        callTool(search, { q: text }, turn("t9"));
      await space.write(
        "MEMORY.md",
        "# 关于\n- 住在杭州滨江\n- 喜欢绿茶",
        turn("t1"),
      );
      await space.write("notes/run.md", "- 周二晨跑 5km", turn("t2", "owner"));
      expect(await q("杭州")).toEqual({
        ok: true,
        value: [
          {
            key: "MEMORY.md",
            line: 1,
            text: "- 住在杭州滨江",
            author: "agent",
            at: "2026-12-25T00:00:00.000Z",
          },
        ],
      });
      expect(await q("5KM 周二")).toMatchObject({
        ok: true,
        value: [{ key: "notes/run.md", author: "owner" }],
      });
      await space.write("MEMORY.md", "- 住在上海", turn("t3"));
      await space.write("notes/run.md", null, turn("t4", "owner"));
      expect(await q("杭州")).toEqual({ ok: true, value: [] });
      expect(await q("5km")).toEqual({ ok: true, value: [] });
      expect(await q("上海")).toMatchObject({
        value: [{ key: "MEMORY.md", line: 0 }],
      });
    }
  });

  test("memoryCorpus indexes each distinct line once", async () => {
    const space = openMemory({ store: createMemoryStore() });
    await space.write("notes/a.md", "- x1\n\n- x1\n- y2", turn("t1"));
    const [doc] = await memoryCorpus(space).load(["notes/a.md", "missing"]);
    expect(doc?.chunks.map((c) => [c.text, c.attrs?.line])).toEqual([
      ["- x1", 0],
      ["- y2", 3],
    ]);
    expect(doc?.version).toBe(1);
  });
});

describe("file view", () => {
  test("a note with as long a name as a file may have is written", async () => {
    const d = await tmp();
    const space = openMemory({ store: createMemoryStore() });
    const key = `notes/${"长".repeat(84)}.md`;
    await space.write(key, "- 一条", turn("t0"));
    await createFileView(space, d).materialize();
    expect(await readFile(join(d, key), "utf8")).toBe("- 一条");
  });

  test("materialize, capture a turn, conflicts keep the store, strays are not pushed", async () => {
    const d = await tmp();
    const space = openMemory({ store: createMemoryStore() });
    await space.write("MEMORY.md", "- 住在杭州", turn("t0"));
    const view = createFileView(space, join(d, "work"));
    await view.materialize();
    expect(await readFile(join(d, "work", "MEMORY.md"), "utf8")).toBe(
      "- 住在杭州",
    );

    await mkdir(join(d, "work", "notes"), { recursive: true });
    await writeFile(join(d, "work", "notes", "people.md"), "- 某人");
    await writeFile(join(d, "work", "scratch.json"), "{}");
    const r = await view.capture(turn("t1"));
    expect(r).toMatchObject({
      ok: true,
      written: ["notes/people.md"],
      conflicts: [],
      strays: ["scratch.json"],
    });
    expect((await space.meta()).get(id("某人"))?.origin.id).toBe("t1");

    // Someone else changes the entry note while the agent edits it too.
    await space.write("MEMORY.md", "- 住在上海", turn("other"));
    await writeFile(join(d, "work", "MEMORY.md"), "- 住在北京");
    const c = await view.capture(turn("t2"));
    expect(c).toMatchObject({
      ok: true,
      conflicts: [{ key: "MEMORY.md", lost: "- 住在北京" }],
    });
    expect(await readFile(join(d, "work", "MEMORY.md"), "utf8")).toBe(
      "- 住在上海",
    );
  });

  test("refresh brings store changes into untouched files; deletions propagate both ways", async () => {
    const d = await tmp();
    const space = openMemory({ store: createMemoryStore() });
    await space.write("notes/a.md", "- a 事实", turn("t0"));
    await space.write("notes/b.md", "- b 事实", turn("t0"));
    const view = createFileView(space, join(d, "work"));
    await view.materialize();
    await space.write("notes/a.md", "- a 事实已更新", turn("x"));
    expect(await view.refresh()).toEqual({ updated: ["notes/a.md"] });
    expect(await readFile(join(d, "work", "notes", "a.md"), "utf8")).toBe(
      "- a 事实已更新",
    );
    await rm(join(d, "work", "notes", "b.md"));
    expect(await view.capture(turn("t1"))).toMatchObject({
      ok: true,
      written: ["notes/b.md"],
    });
    expect((await space.load()).snapshot.has("notes/b.md")).toBe(false);
  });

  test("a held capture changes nothing and retries next time", async () => {
    const d = await tmp();
    const space = openMemory({ store: createMemoryStore() });
    await space.write("notes/a.md", facts, turn("t0"));
    const view = createFileView(space, join(d, "work"));
    await view.materialize();
    await writeFile(join(d, "work", "notes", "a.md"), "");
    const r = await view.capture(turn("t1"));
    expect(r).toMatchObject({ ok: false, reason: "guard" });
    expect((await space.load()).snapshot.get("notes/a.md")).toBe(facts);
    expect(await readFile(join(d, "work", "notes", "a.md"), "utf8")).toBe("");
  });
});
