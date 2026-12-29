import { describe, expect, test } from "bun:test";
import {
  type Attribution,
  assess,
  defaultHealthPolicy,
  deriveBudget,
  type LineMeta,
  lineage,
  lineId,
} from "../src/core/index.ts";

const now = new Date("2026-12-25T00:00:00Z");
const turn: Attribution = {
  kind: "turn",
  id: "t",
  author: "agent",
  at: "2026-12-01T00:00:00Z",
};
const kinds = (f: { kind: string }[]) => f.map((x) => x.kind);

describe("assess", () => {
  test("healthy notes have no findings", () => {
    const snap = new Map([
      ["MEMORY.md", "- 要点"],
      ["notes/a.md", "- 一条事实"],
    ]);
    expect(
      assess({
        snapshot: snap,
        stats: [{ path: "notes/a.md", modifiedAt: "2026-12-20T00:00:00Z" }],
        meta: new Map(),
        budget: deriveBudget(),
        now,
      }),
    ).toEqual([]);
  });

  test("entry over budget comes first, then strays and large notes", () => {
    const snap = new Map([
      ["MEMORY.md", "字".repeat(100)],
      ["notes/big.md", "字".repeat(100)],
      ["x.json", "{}"],
    ]);
    const f = assess({
      snapshot: snap,
      stats: [],
      meta: new Map(),
      budget: deriveBudget(100),
      now,
    });
    expect(kinds(f)).toEqual([
      "entry_over_budget",
      "note_too_large",
      "stray_file",
    ]);
  });

  test("stale uses the later of last change and last confirmation", () => {
    const snap = new Map([
      ["notes/a.md", "- 旧事实"],
      ["notes/b.md", "- 另一条旧事实"],
    ]);
    const stats = [
      { path: "notes/a.md", modifiedAt: "2026-06-01T00:00:00Z" },
      { path: "notes/b.md", modifiedAt: "2026-06-01T00:00:00Z" },
    ];
    const meta = lineage(new Map(), new Map(), snap, turn).meta;
    const id = lineId("另一条旧事实") as string;
    meta.set(id, {
      ...(meta.get(id) as LineMeta),
      confirmedAt: "2026-12-01T00:00:00Z",
    });
    const f = assess({
      snapshot: snap,
      stats,
      meta,
      budget: deriveBudget(),
      now,
    });
    expect(
      f
        .filter((x) => x.kind === "stale")
        .map((x) => ("path" in x ? x.path : "")),
    ).toEqual(["notes/a.md"]);
  });

  test("a note may have days of its own", () => {
    const snap = new Map(
      ["a", "b", "c", "d"].map((n) => [`notes/${n}.md`, `- fact ${n}`]),
    );
    const at = (days: number) =>
      new Date(now.getTime() - days * 86_400_000).toISOString();
    const f = assess({
      snapshot: snap,
      stats: [
        { path: "notes/a.md", modifiedAt: at(8) },
        { path: "notes/b.md", modifiedAt: at(8) },
        { path: "notes/c.md", modifiedAt: at(400) },
        { path: "notes/d.md", modifiedAt: at(400) },
      ],
      meta: new Map(),
      budget: deriveBudget(),
      now,
      policy: {
        ...defaultHealthPolicy,
        staleDaysOf: { "notes/a.md": 7, "notes/c.md": Infinity },
      },
    }).filter((x) => x.kind === "stale");
    expect(f).toMatchObject([
      { path: "notes/a.md", days: 8 },
      { path: "notes/d.md", days: 400 },
    ]);
  });

  test("exact and near duplicates among notes; the entry note may repeat a note", () => {
    const snap = new Map([
      ["MEMORY.md", "- 每周三下午开组会"],
      ["notes/a.md", "- 每周三下午开组会\n- 主人喜欢喝美式咖啡不加糖"],
      ["notes/b.md", "- 每周三下午开组会\n- 主人喜欢喝美式咖啡不加糖。。"],
      ["notes/c.md", "- 主人喜欢喝美式咖啡不加糖呢"],
    ]);
    const f = assess({
      snapshot: snap,
      stats: [],
      meta: new Map(),
      budget: deriveBudget(),
      now,
    }).filter((x) => x.kind === "duplicate");
    expect(f.map((x) => ("exact" in x ? x.exact : null))).toEqual([
      true,
      true,
      false,
    ]);
  });

  test("repeats of a shared space and unsourced verdicts", () => {
    const snap = new Map([["notes/a.md", "- 主人住在杭州西湖区\n- 另一条"]]);
    const meta = lineage(new Map(), new Map(), snap, turn).meta;
    const other = lineId("另一条") as string;
    meta.set(other, { ...(meta.get(other) as LineMeta), verdict: "unsourced" });
    const f = assess({
      snapshot: snap,
      stats: [],
      meta,
      budget: deriveBudget(),
      now,
      shared: ["主人住在杭州西湖区。"],
    });
    expect(kinds(f)).toEqual(["duplicate_shared", "unsourced"]);
  });
});
