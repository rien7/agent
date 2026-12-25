import { describe, expect, test } from "bun:test";
import { parseRef } from "@rien7/agent-context/core";
import { resolverContract, sourceContract } from "@rien7/agent-context/testkit";
import type { Attribution } from "../src/core/index.ts";
import {
  createMemoryStore,
  memoryResolver,
  memorySource,
  openMemory,
} from "../src/index.ts";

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
  await space.write(
    "notes/trips.md",
    "# 旅行\n- 去过海边\n[海边](chat:message/m1)",
    turn,
  );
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
    expect(blocks[0]?.ref).toBe("memory:note/MEMORY.md");
    const resolver = memoryResolver(await filled());
    const ref = parseRef("memory:note/notes/trips.md", {});
    if (!ref || ref.form !== "full") throw new Error("not a ref");
    const card = await resolver.resolve(ref, {
      scope: { conversation: "c" },
      budget: 1000,
    });
    expect(card).toMatchObject({
      ref: "memory:note/notes/trips.md",
      title: "旅行",
      text: "# 旅行\n- 去过海边\n[海边](chat:message/m1)",
      refs: ["chat:message/m1"],
    });
  });

  test("an empty memory gives no blocks", async () => {
    const source = memorySource(openMemory({ store: createMemoryStore() }));
    expect(await source.blocks(scopes[0] as never)).toEqual([]);
  });

  sourceContract(test, async () => {
    const space = await filled();
    return {
      source: memorySource(space),
      scopes,
      resolvers: [memoryResolver(space)],
    };
  });
  resolverContract(test, async () => ({
    resolver: memoryResolver(await filled()),
    known: ["memory:note/MEMORY.md", "memory:note/notes/trips.md"],
  }));
});
