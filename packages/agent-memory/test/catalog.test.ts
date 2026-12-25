import { expect, test } from "bun:test";
import { catalog, deriveBudget, isNote, noteTitle } from "../src/core/index.ts";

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
  expect(c.entries.map((e) => [e.path, e.title])).toEqual([
    ["notes/work.md", "工作约定 一律周报"],
    ["notes/people.md", "身边的人"],
  ]);
  expect(c.strays).toEqual(["draft.txt", "notes/log.jsonl"]);
});

test("titles fall back to the file name and are clipped", () => {
  expect(noteTitle("notes/empty-note.md", "\n---\n")).toBe("empty-note");
  expect(noteTitle("notes/a.md", "字".repeat(50), 10)).toBe(
    `${"字".repeat(9)}…`,
  );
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
