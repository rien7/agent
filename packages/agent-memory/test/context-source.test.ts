import { describe, expect, test } from "bun:test";
import { sourceContract } from "@rien7/agent-context/testkit";
import type { Attribution } from "../src/core/index.ts";
import { createMemoryStore, memorySource, openMemory } from "../src/index.ts";

const turn: Attribution = {
  kind: "turn",
  id: "t1",
  author: "agent",
  at: "2026-12-25T00:00:00.000Z",
};
const scopes = [
  { conversation: "c", now: "2026-12-25T00:00:00.000Z" },
  {
    conversation: "c",
    now: "2026-12-25T00:00:00.000Z",
    opening: { reason: "new" as const, warm: false },
  },
];

async function filled() {
  const space = openMemory({ store: createMemoryStore() });
  await space.write("MEMORY.md", "- 喜欢喝茶", turn);
  await space.write("notes/trips.md", "# 旅行\n- 去过海边", turn);
  return space;
}

describe("memory source", () => {
  test("the entry note and the catalog as stable blocks; notes resolve", async () => {
    const source = memorySource(await filled());
    const blocks = await source.blocks(scopes[0] as never);
    expect(blocks.map((b) => [b.id, b.text])).toEqual([
      ["memory.entry", "- 喜欢喝茶"],
      ["memory.catalog", "- notes/trips.md: 旅行"],
    ]);
    expect(await source.resolve?.("memory:doc/notes/trips.md")).toBe(
      "# 旅行\n- 去过海边",
    );
    expect(await source.resolve?.("memory:doc/notes/none.md")).toBeNull();
  });

  test("an empty memory gives no blocks", async () => {
    const source = memorySource(openMemory({ store: createMemoryStore() }));
    expect(await source.blocks(scopes[0] as never)).toEqual([]);
  });

  sourceContract(test, async () => ({
    source: memorySource(await filled()),
    scopes,
  }));
});
