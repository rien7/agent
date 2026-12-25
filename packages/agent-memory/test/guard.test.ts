import { describe, expect, test } from "bun:test";
import {
  type Attribution,
  defaultGuardPolicy,
  guard,
  lineage,
} from "../src/core/index.ts";

const snap = (files: Record<string, string>) => new Map(Object.entries(files));
const by = (author: Attribution["author"]): Attribution => ({
  kind: author === "owner" ? "owner" : "turn",
  id: "w",
  author,
  at: "2026-12-25T00:00:00Z",
});
const facts = (n: number, tag = "") =>
  Array.from(
    { length: n },
    (_, i) => `- 第${i}条长期事实${tag}，内容足够长以便计数`,
  ).join("\n");
const policy = { ...defaultGuardPolicy, massDeleteMinChars: 50 };

describe("guard", () => {
  test("ordinary edits pass", () => {
    const before = snap({ "MEMORY.md": facts(10) });
    const after = snap({ "MEMORY.md": `${facts(10)}\n- 新事实` });
    expect(
      guard({ before, after, mode: "turn", meta: new Map(), policy }),
    ).toEqual({ ok: true });
  });

  test("removing more than 30% of content is held", () => {
    const lines = facts(10).split("\n");
    const before = snap({ "notes/a.md": lines.join("\n") });
    const after = snap({ "notes/a.md": lines.slice(0, 6).join("\n") });
    const r = guard({ before, after, mode: "turn", meta: new Map(), policy });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.violations[0]).toMatchObject({ kind: "mass_delete" });
  });

  test("exactly the threshold passes, and moving content between notes is not deletion", () => {
    const lines = facts(10).split("\n");
    const before = snap({ "notes/a.md": lines.join("\n") });
    expect(
      guard({
        before,
        after: snap({ "notes/a.md": lines.slice(0, 7).join("\n") }),
        mode: "turn",
        meta: new Map(),
        policy,
      }).ok,
    ).toBe(true);
    const moved = snap({
      "notes/a.md": lines.slice(0, 2).join("\n"),
      "notes/b.md": lines.slice(2).join("\n"),
    });
    expect(
      guard({ before, after: moved, mode: "turn", meta: new Map(), policy }).ok,
    ).toBe(true);
  });

  test("rewording many lines is an edit, not a deletion", () => {
    const before = snap({ "notes/a.md": facts(10) });
    const after = snap({ "notes/a.md": facts(10, "（已更新）") });
    expect(
      guard({ before, after, mode: "turn", meta: new Map(), policy }).ok,
    ).toBe(true);
  });

  test("a near-empty memory is not ratio-checked", () => {
    expect(
      guard({
        before: snap({ "a.md": "短" }),
        after: snap({ "a.md": "" }),
        mode: "turn",
        meta: new Map(),
      }).ok,
    ).toBe(true);
  });

  test("owner lines may change in a turn but not in a job", () => {
    const before = snap({ "MEMORY.md": `${facts(10)}\n- 主人写的一行` });
    const meta = lineage(new Map(), snap({}), before, by("owner")).meta;
    const after = snap({ "MEMORY.md": facts(10) });
    expect(guard({ before, after, mode: "turn", meta, policy }).ok).toBe(true);
    const r = guard({ before, after, mode: "job", meta, policy });
    expect(r.ok).toBe(false);
    if (!r.ok) expect(r.violations.map((v) => v.kind)).toEqual(["owner_lines"]);
  });

  test("non-notes files and oversized files are held; untouched existing files are not re-judged", () => {
    const r = guard({
      before: snap({ "old.txt": "legacy" }),
      after: snap({
        "old.txt": "legacy",
        "x.json": "{}",
        "big.md": "字".repeat(30000),
      }),
      mode: "turn",
      meta: new Map(),
    });
    expect(r.ok).toBe(false);
    if (!r.ok) {
      expect(r.violations).toContainEqual({
        kind: "extension",
        paths: ["x.json"],
      });
      expect(r.violations.find((v) => v.kind === "quota")).toMatchObject({
        oversized: [{ path: "big.md", bytes: 90000 }],
      });
    }
  });
});
