import { expect, test } from "bun:test";
import {
  catalog,
  deriveBudget,
  isNote,
  noteExcerpt,
  noteTitle,
} from "../src/core/index.ts";

test("catalog lists notes newest first and reports strays", () => {
  const snap = new Map([
    ["MEMORY.md", "# 要点"],
    ["notes/people.md", "# 身边的人\n- 某人"],
    ["notes/work.md", "- **工作约定** 一律周报"],
    ["notes/log.jsonl", "{}"],
    ["draft.txt", "x"],
  ]);
  const stats = [
    { path: "notes/people.md", modifiedAt: "2026-12-01T00:00:00Z" },
    { path: "notes/work.md", modifiedAt: "2026-12-20T00:00:00Z" },
  ];
  const c = catalog(snap, stats);
  expect(c.entries.map((e) => [e.path, e.title, e.excerpt])).toEqual([
    ["notes/work.md", "工作约定 一律周报", ""],
    ["notes/people.md", "身边的人", "某人"],
  ]);
  expect(c.strays).toEqual(["draft.txt", "notes/log.jsonl"]);
});

test("titles fall back to the file name and are clipped", () => {
  expect(noteTitle("notes/empty-note.md", "\n---\n")).toBe("empty-note");
  expect(noteTitle("notes/a.md", "字".repeat(50), 10)).toBe(
    `${"字".repeat(9)}…`,
  );
});

test("the excerpt is the first sentence under the title, unmarked and clipped", () => {
  const of = (body: string) => noteExcerpt(`# Title\n\n${body}`);
  expect(of("## Part\n- **Waiting** for [Ann](m:2d3e4f5a6b). Then ship.")).toBe(
    "Waiting for Ann.",
  );
  expect(of("版本 0.9.1 发了。下一步是文档。")).toBe("版本 0.9.1 发了。");
  expect(of("- [ ] call back\n- more")).toBe("call back");
  expect(of("字".repeat(200))).toBe(`${"字".repeat(79)}…`);
  expect(of("")).toBe("");
  // Without a heading the first line is the title.
  expect(noteExcerpt("first line\nsecond line")).toBe("second line");
});

test("isNote", () => {
  expect(isNote("notes/a/b.md")).toBe(true);
  expect(isNote("notes/a.txt")).toBe(false);
  expect(isNote("MEMORY.md")).toBe(false);
});

test("one root derives every budget", () => {
  expect(deriveBudget(4000)).toEqual({
    root: 4000,
    entry: 2400,
    catalog: 1200,
    findings: 400,
    note: 2400,
  });
  expect(() => deriveBudget(0)).toThrow();
  expect(() =>
    deriveBudget(100, { entry: 0.8, catalog: 0.3, findings: 0 }),
  ).toThrow();
});
