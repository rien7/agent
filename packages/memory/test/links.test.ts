import { expect, test } from "bun:test";
import { lineId, links } from "../src/core/index.ts";

test("links and backlinks per line", () => {
  const uuid = "0193f2a4-7b1c-7d3e-9a8b-1c2d3e4f5a6b";
  const note = `- 搬家到杭州 [当时说的](m:2d3e4f5a6b)\n- 预算见 agent:message/${uuid} 和 [同一条](m:2d3e4f5a6b)\n- 没有引用`;
  const r = links(new Map([["a.md", note]]), { m: "agent:message" });
  const first = lineId("搬家到杭州 [当时说的](m:2d3e4f5a6b)") as string;
  expect(r.byLine.get(first)?.map((x) => x.text)).toEqual(["m:2d3e4f5a6b"]);
  expect(r.byLine.size).toBe(2);
  expect(r.backlinks.get("agent:message/~2d3e4f5a6b")).toHaveLength(2);
  expect(r.backlinks.get(`agent:message/${uuid}`)).toHaveLength(1);
});
