import { describe, expect, test } from "bun:test";
import {
  type Attribution,
  defaultGuardPolicy,
  guard,
  lineage,
  violationText,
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

  test("a person's own write may remove as much as they like; what is not theirs may not", () => {
    const at = {
      before: snap({ "notes/a.md": facts(10), "notes/b.md": facts(10, "b") }),
      after: snap({ "notes/a.md": "- 只剩一条" }),
      meta: new Map(),
      policy,
    };
    expect(guard({ ...at, mode: "turn", by: "owner" })).toEqual({ ok: true });
    for (const kind of ["turn", "job", "system"] as const)
      expect(guard({ ...at, mode: "turn", by: kind })).toMatchObject({
        violations: [{ kind: "mass_delete" }],
      });
    // An upkeep job is one, whoever it is said to be for.
    expect(guard({ ...at, mode: "job", by: "owner" }).ok).toBe(false);
    // The rest of the guard is there for them too.
    expect(
      guard({
        ...at,
        after: snap({ "notes/a.txt": "x" }),
        mode: "turn",
        by: "owner",
      }),
    ).toMatchObject({ violations: [{ kind: "extension" }] });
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

  describe("notes left out of the deletion limit", () => {
    const exempt = { ...policy, massDeleteExempt: ["notes/status.md"] };
    const check = (
      before: Record<string, string>,
      after: Record<string, string>,
      meta: Parameters<typeof guard>[0]["meta"] = new Map(),
    ) => {
      const r = guard({
        before: snap(before),
        after: snap(after),
        mode: "turn",
        meta,
        policy: exempt,
      });
      return r.ok ? [] : r.violations.map((v) => v.kind);
    };
    const others = facts(10);
    const status = facts(10, "（现状）");
    const half = others.split("\n").slice(0, 5).join("\n");

    test("one of them may be written over or deleted whole; no other may", () => {
      const before = { "notes/status.md": status, "notes/a.md": others };
      expect(
        check(before, { ...before, "notes/status.md": "- all of it is new" }),
      ).toEqual([]);
      expect(check(before, { "notes/a.md": others })).toEqual([]);
      expect(check(before, { ...before, "notes/a.md": half })).toEqual([
        "mass_delete",
      ]);
      // Both in one write: the other's deletion still counts.
      expect(
        check(before, { "notes/status.md": "x", "notes/a.md": half }),
      ).toEqual(["mass_delete"]);
    });

    test("a large one makes no room for deletions in the others", () => {
      const before = {
        "notes/status.md": facts(200, "（现状）"),
        "notes/a.md": others,
      };
      expect(check(before, { ...before, "notes/a.md": half })).toEqual([
        "mass_delete",
      ]);
    });

    test("moving the others' lines into one is deleting them", () => {
      expect(
        check(
          { "notes/status.md": status, "notes/a.md": others },
          { "notes/status.md": others, "notes/a.md": "" },
        ),
      ).toEqual(["mass_delete"]);
    });

    test("a person's lines stay in them too", () => {
      const before = { "notes/status.md": "- 主人定的截止日期\n- 旧的进展" };
      const { meta } = lineage(
        new Map(),
        snap({}),
        snap({ "notes/status.md": "- 主人定的截止日期" }),
        by("owner"),
      );
      expect(check(before, { "notes/status.md": "- 新的进展" }, meta)).toEqual([
        "owner_lines",
      ]);
      expect(
        check(
          before,
          { "notes/status.md": "- 主人定的截止日期\n- 新的进展" },
          meta,
        ),
      ).toEqual([]);
    });
  });

  test("notes where a person's lines are not kept: any writer changes them there, and nowhere else", () => {
    const shared = "notes/status.md";
    const files = {
      [shared]: "- 主人写的现状\n- 两处都有的一行",
      "notes/a.md": "- 主人写的约定\n- 两处都有的一行",
    };
    const { meta } = lineage(new Map(), snap({}), snap(files), by("owner"));
    const check = (
      after: Record<string, string>,
      more: { meta?: typeof meta; mode?: "job" } = {},
    ) => {
      const r = guard({
        before: snap(files),
        after: snap(after),
        mode: "turn",
        meta,
        policy: { ...policy, ownerLinesExempt: [shared] },
        ...more,
      });
      return r.ok ? [] : r.violations;
    };
    for (const mode of [undefined, "job"] as const)
      expect(
        check({ ...files, [shared]: "- 全新" }, { mode: mode as "job" }),
      ).toEqual([]);
    expect(check({ "notes/a.md": files["notes/a.md"] })).toEqual([]);
    // The other note keeps its own, whatever the shared one has of them.
    const moved = { ...files, "notes/a.md": "- 主人写的约定" };
    const held = [
      {
        kind: "owner_lines",
        lines: [{ path: "notes/a.md", text: "- 两处都有的一行" }],
      },
    ];
    expect(check(moved)).toMatchObject(held);
    // The same where it is not known which notes a line was written in.
    const unknown = new Map(
      [...meta].map(([id, { notes: _, ...m }]) => [id, m] as const),
    );
    expect(check(moved, { meta: unknown })).toMatchObject(held);
    // Without the policy it is kept in both.
    expect(
      guard({
        before: snap(files),
        after: snap({ ...files, [shared]: "- 全新" }),
        mode: "turn",
        meta,
        policy: { ...policy, massDeleteExempt: [shared] },
      }),
    ).toMatchObject({ ok: false, violations: [{ kind: "owner_lines" }] });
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

  describe("lines a person wrote", () => {
    const line = "- 不要在晚上发消息";
    const theirs = snap({ "MEMORY.md": `# 要求\n${line}\n- [ ] 交水电费` });
    const written = lineage(new Map(), snap({}), theirs, by("owner")).meta;
    const before = snap({
      "MEMORY.md": `${theirs.get("MEMORY.md")}\n- 自动写的一行`,
    });
    const meta = lineage(written, theirs, before, by("agent")).meta;
    const check = (
      after: Record<string, string>,
      who: Attribution["kind"] = "turn",
    ) =>
      guard({
        before,
        after: snap(after),
        mode: who === "job" ? "job" : "turn",
        by: who,
        meta,
        policy,
      });
    const kinds = (r: ReturnType<typeof guard>) =>
      r.ok ? [] : r.violations.map((v) => v.kind);
    const rest = `# 要求\n- [ ] 交水电费`;

    test("removed, reworded or struck out: refused for turns, jobs and the system, not for the person", () => {
      for (const after of [
        rest,
        `${rest}\n- 可以在晚上发消息`,
        `${rest}\n- 不要，在晚上发消息`,
        `${rest}\n- ~~不要在晚上发消息~~`,
        `# 要求\n${line}\n- [x] 交水电费`,
        "",
      ]) {
        expect(kinds(check({ "MEMORY.md": after }))).toEqual(["owner_lines"]);
        expect(kinds(check({ "MEMORY.md": after }, "job"))).toEqual([
          "owner_lines",
        ]);
        expect(kinds(check({ "MEMORY.md": after }, "system"))).toEqual([
          "owner_lines",
        ]);
        expect(check({ "MEMORY.md": after }, "owner").ok).toBe(true);
      }
      expect(kinds(check({}))).toEqual(["owner_lines"]);
    });

    test("moved to another note, it is gone from the one they wrote it in", () => {
      const r = check({ "MEMORY.md": rest, "notes/a.md": line });
      expect(kinds(r)).toEqual(["owner_lines"]);
      if (!r.ok)
        expect(r.violations[0]).toMatchObject({
          lines: [{ path: "MEMORY.md", text: line }],
        });
    });

    test("around it anything may change: order, list marker, other lines", () => {
      expect(
        check({
          "MEMORY.md": `# 要求\n1. [ ] 交水电费\n  * 不要在晚上发消息\n- 另一行`,
        }).ok,
      ).toBe(true);
    });

    test("a copy an agent made elsewhere is the agent's to remove", () => {
      const copied = snap({
        "MEMORY.md": before.get("MEMORY.md") as string,
        "notes/a.md": `# 要求\n- 细节`,
      });
      const m = lineage(meta, before, copied, by("agent")).meta;
      expect(
        guard({
          before: copied,
          after: snap({
            "MEMORY.md": before.get("MEMORY.md") as string,
            "notes/a.md": "- 细节",
          }),
          mode: "turn",
          meta: m,
          policy,
        }).ok,
      ).toBe(true);
    });

    test("where they move it, it is kept from then on", () => {
      const moved = snap({ "MEMORY.md": rest, "notes/a.md": line });
      const m = lineage(meta, before, moved, by("owner")).meta;
      const r = guard({
        before: moved,
        after: snap({ "MEMORY.md": `${rest}\n${line}`, "notes/a.md": "" }),
        mode: "turn",
        meta: m,
        policy,
      });
      expect(r.ok).toBe(false);
    });

    test("the reason quotes a few of the lines and counts the rest", () => {
      const many = snap({ "MEMORY.md": facts(5) });
      const r = guard({
        before: many,
        after: snap({ "MEMORY.md": "" }),
        mode: "turn",
        meta: lineage(new Map(), snap({}), many, by("owner")).meta,
      });
      if (r.ok) throw new Error("expected a violation");
      const text = violationText(r.violations[0] as never);
      expect(text).toContain('MEMORY.md: "- 第0条长期事实');
      expect(text).toContain("2 more");
    });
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
