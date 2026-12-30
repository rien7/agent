import { describe, expect, test } from "bun:test";
import { parseRef } from "@rien7/agent-context/core";
import { resolverContract, sourceContract } from "@rien7/agent-context/testkit";
import { type Attribution, deriveBudget } from "../src/core/index.ts";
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
      ["memory.catalog", "- notes/trips.md: 旅行 — 去过海边"],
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

  test("a note with a name in any script resolves, and a link to it is one of a note's", async () => {
    const space = await filled();
    await space.write("notes/c-妈妈.md", "# 妈妈\n- 喜欢花", turn);
    await space.write(
      "notes/家.md",
      "# 家\n[她](memory:note/notes/c-妈妈.md)",
      turn,
    );
    const resolver = memoryResolver(space);
    const card = async (text: string) => {
      const ref = parseRef(text, {});
      if (!ref || ref.form !== "full") throw new Error("not a ref");
      return resolver.resolve(ref, {
        scope: { conversation: "c" },
        budget: 1000,
      });
    };
    expect(await card("memory:note/notes/c-妈妈.md")).toMatchObject({
      ref: "memory:note/notes/c-妈妈.md",
      title: "妈妈",
    });
    expect(await card("memory:note/notes/家.md")).toMatchObject({
      refs: ["memory:note/notes/c-妈妈.md"],
    });
  });

  test("excerpts take what the catalog budget leaves, by key; every title stays", async () => {
    const space = openMemory({
      store: createMemoryStore(),
      policy: { budget: { ...deriveBudget(), catalog: 26 } },
    });
    for (const n of ["c", "b", "a"])
      await space.write(`notes/${n}.md`, `# ${n}\n${n}说的话有十个字。`, turn);
    const text = async () =>
      (await memorySource(space).blocks(scopes[0] as never))[0]?.text
        .split("\n")
        .sort();
    expect(await text()).toEqual([
      "- notes/a.md: a — a说的话有十个字。",
      "- notes/b.md: b",
      "- notes/c.md: c",
    ]);
    // Whichever changed last, the same ones have theirs.
    await space.write("notes/c.md", "# c\n换了一句别的话。", turn);
    expect(await text()).toEqual([
      "- notes/a.md: a — a说的话有十个字。",
      "- notes/b.md: b",
      "- notes/c.md: c",
    ]);
  });

  test("watch tells of every change through the space, until it is let go", async () => {
    const space = await filled();
    let n = 0;
    const off = memorySource(space).watch?.("c", () => n++);
    await space.write("MEMORY.md", "- 喜欢喝咖啡", turn);
    // Nothing changed, nothing is told.
    await space.write("MEMORY.md", "- 喜欢喝咖啡", turn);
    expect(n).toBe(1);
    off?.();
    await space.write("MEMORY.md", "- 喜欢喝水", turn);
    expect(n).toBe(1);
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
