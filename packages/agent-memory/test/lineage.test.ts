import { describe, expect, test } from "bun:test";
import {
  type Attribution,
  type LineMeta,
  lineage,
  lineId,
} from "../src/core/index.ts";

const turn = (id: string, at = "2026-12-25T10:00:00Z"): Attribution => ({
  kind: "turn",
  id,
  author: "agent",
  at,
  evidence: [`agent:message/${id}`],
  anchors: [{ at, timeZone: "Asia/Shanghai" }],
});
const snap = (files: Record<string, string>) => new Map(Object.entries(files));
const id = (s: string) => lineId(s) as string;

describe("lineage", () => {
  test("new lines get the write's attribution", () => {
    const r = lineage(
      new Map(),
      snap({}),
      snap({ "notes/a.md": "- 住在杭州" }),
      turn("t1"),
    );
    expect(r.added).toEqual([id("住在杭州")]);
    expect(r.meta.get(id("住在杭州"))).toMatchObject({
      author: "agent",
      origin: { id: "t1" },
    });
  });

  test("a whole-file rewrite keeps unchanged lines' metadata, and moves keep it too", () => {
    const first = lineage(
      new Map(),
      snap({}),
      snap({ "notes/a.md": "- 住在杭州\n- 喜欢跑步" }),
      turn("t1"),
    );
    const before = snap({ "notes/a.md": "- 住在杭州\n- 喜欢跑步" });
    const after = snap({
      "notes/a.md": "* 喜欢跑步。",
      "notes/b.md": "住在杭州",
    });
    const r = lineage(first.meta, before, after, turn("t2"));
    expect(r.added).toEqual([]);
    expect(r.meta.get(id("住在杭州"))?.origin.id).toBe("t1");
    expect(r.meta.get(id("喜欢跑步"))?.origin.id).toBe("t1");
  });

  test("an edited line records what it replaced and inherits its anchors", () => {
    const old = "每周三下午开组会";
    const first = lineage(
      new Map(),
      snap({}),
      snap({ "a.md": old }),
      turn("t1", "2026-12-01T09:00:00Z"),
    );
    const r = lineage(
      first.meta,
      snap({ "a.md": old }),
      snap({ "a.md": "每周四下午开组会" }),
      turn("t2"),
    );
    const m = r.meta.get(id("每周四下午开组会")) as LineMeta;
    expect(m.origin.id).toBe("t2");
    expect(m.derivedFrom).toEqual([id(old)]);
    expect(m.anchors.map((a) => a.at)).toEqual([
      "2026-12-01T09:00:00Z",
      "2026-12-25T10:00:00Z",
    ]);
    expect(m.confirmedAt).toBeUndefined();
    expect(r.retired.map((x) => x.lineId)).toEqual([id(old)]);
  });

  test("an unrelated new line is not derived from a removed one", () => {
    const first = lineage(
      new Map(),
      snap({}),
      snap({ "a.md": "每周三下午开组会" }),
      turn("t1"),
    );
    const r = lineage(
      first.meta,
      snap({ "a.md": "每周三下午开组会" }),
      snap({ "a.md": "喜欢喝咖啡" }),
      turn("t2"),
    );
    expect(r.meta.get(id("喜欢喝咖啡"))?.derivedFrom).toBeUndefined();
  });

  test("same-note candidates win over other notes", () => {
    const before = snap({
      "a.md": "每周三下午开组会",
      "b.md": "每周三下午开例会",
    });
    const first = lineage(new Map(), snap({}), before, turn("t1"));
    const r = lineage(
      first.meta,
      before,
      snap({ "a.md": "每周四下午开组会" }),
      turn("t2"),
    );
    expect(r.meta.get(id("每周四下午开组会"))?.derivedFrom).toEqual([
      id("每周三下午开组会"),
    ]);
  });

  test("a line restored verbatim gets its old metadata back from the tombstones", () => {
    const first = lineage(
      new Map(),
      snap({}),
      snap({ "a.md": "住在杭州" }),
      turn("t1"),
    );
    const gone = lineage(
      first.meta,
      snap({ "a.md": "住在杭州" }),
      snap({ "a.md": "" }),
      turn("t2"),
    );
    const tombstones = new Map(gone.retired.map((m) => [m.lineId, m]));
    const back = lineage(
      tombstones,
      snap({ "a.md": "" }),
      snap({ "a.md": "住在杭州" }),
      turn("t3"),
    );
    expect(back.meta.get(id("住在杭州"))?.origin.id).toBe("t1");
  });
});
