import { describe, expect, test } from "bun:test";
import { createMemoryIndex, syncIndex } from "@rien7/agent-index";
import { invoke } from "@rien7/agent-tools";
import { extractRefs, pageText, parseRef } from "../src/core/index.ts";
import {
  type ContextTool,
  contextTools,
  resolverRegistry,
  snippet,
} from "../src/recall.ts";
import {
  type ConversationArchive,
  type ConversationMessage,
  conversationCorpus,
  conversationResolver,
  messagesAround,
} from "../src/sources/index.ts";
import { scriptedResolver } from "../src/testing.ts";
import { resolverContract } from "../src/testkit.ts";

const id = (n: number) =>
  `0193f0a0-0000-7000-8000-${String(n).padStart(12, "0")}`;
const message = (
  c: string,
  n: number,
  from: ConversationMessage["from"],
  text: string,
): ConversationMessage => ({
  id: id(n),
  ref: `chat:message/${id(n)}`,
  from,
  at: `2026-12-2${c === "a" ? 4 : 5}T10:${String(n).padStart(2, "0")}:00.000Z`,
  text,
});

function archive(): ConversationArchive & {
  data: Map<string, ConversationMessage[]>;
} {
  const data = new Map<string, ConversationMessage[]>([
    [
      "a",
      [
        message("a", 1, "person", "我们下周去海边，订青岛的酒店"),
        message("a", 2, "agent", "好的，青岛三晚"),
        message("a", 3, "person", "顺便看一下天气"),
      ],
    ],
    [
      "b",
      [
        message("b", 4, "person", "整理账单"),
        message("b", 5, "agent", "已整理"),
      ],
    ],
  ]);
  return {
    data,
    versions: async () => new Map([...data].map(([k, v]) => [k, v.length])),
    messages: async (c) => data.get(c) ?? [],
    get: async (ref) => {
      for (const [conversation, ms] of data) {
        const m = ms.find((x) => x.ref === ref);
        if (m) return { ...m, conversation };
      }
      return null;
    },
    find: async (suffix) =>
      [...data.values()]
        .flat()
        .map((m) => m.ref)
        .filter((r) => r.replaceAll("-", "").endsWith(suffix)),
  };
}

describe("references", () => {
  test("paths are ids in links, never bare", () => {
    expect(parseRef("memory:note/notes/trips.md", {})).toMatchObject({
      kind: "memory:note",
      id: "notes/trips.md",
    });
    for (const bad of [
      "memory:note/notes/../a.md",
      "memory:note/a.",
      "memory:note/a/",
      "memory:note/./a",
    ])
      expect(parseRef(bad, {})).toBeNull();
    expect(
      extractRefs(
        "agent:message/abc. memory:note/notes/a.md [x](memory:note/notes/a.md)",
        {},
      ).map((f) => f.ref.text),
    ).toEqual(["agent:message/abc", "memory:note/notes/a.md"]);
  });

  test("an id in any script is one; a bare one is ASCII, and ends where other text goes on", () => {
    for (const id of [
      "notes/c-妈妈.md",
      "妈妈",
      "ノート/がくせい.md",
      "notes/été.v2.md",
      "заметки/план.md",
      "notes/👩‍👧.md",
      "notes/𠮷野.md",
    ])
      expect(parseRef(`memory:note/${id}`, {})).toMatchObject({
        kind: "memory:note",
        id,
      });
    for (const bad of [
      "memory:note/妈妈.",
      "memory:note/妈妈/../a.md",
      "memory:note/妈妈//a",
      "memory:note/妈\u3000妈",
      "memory:note/妈\u0085妈",
      "memory:note/妈\ud800",
      "memory:note/妈%妈",
    ])
      expect(parseRef(bad, {})).toBeNull();
    expect(
      extractRefs(
        "见[她](memory:note/notes/c-妈妈.md)和agent:message/abc，再看agent:message/def然后",
        {},
      ).map((f) => [f.ref.text, f.label]),
    ).toEqual([
      ["memory:note/notes/c-妈妈.md", "她"],
      ["agent:message/abc", null],
      ["agent:message/def", null],
    ]);
  });

  test("a bare id that goes on in other letters is none, not one cut short", () => {
    const bare = (text: string) => extractRefs(text, {}).map((f) => f.ref.text);
    for (const id of [
      "café",
      "cafe\u0301",
      "x-план",
      "a_σχέδιο",
      "über",
      "v1.été",
      "naïve-plan",
    ])
      expect(bare(`see memory:note/${id} there`)).toEqual([]);
    expect(
      bare("memory:note/abc然后 memory:note/def、 memory:note/ghi. É"),
    ).toEqual(["memory:note/abc", "memory:note/def", "memory:note/ghi"]);
    // As a link it is whole.
    expect(bare("[x](memory:note/café)")).toEqual(["memory:note/café"]);
  });

  test("pages: whole lines, an overlong line is cut, the cursor walks to the end", () => {
    const text = "one\ntwo\nthree";
    expect(pageText(text, 100)).toEqual({ text });
    expect(pageText(text, 2)).toEqual({ text: "one", more: "1" });
    expect(pageText(text, 2, "1")).toEqual({ text: "two", more: "2" });
    expect(pageText(text, 2, "2")).toEqual({ text: "three" });
    expect(pageText(text, 2, "9")).toEqual({ text: "" });
    const long = "x".repeat(100);
    const first = pageText(long, 10);
    expect(first.more).toMatch(/^0:\d+$/);
    let all = first.text;
    let cursor = first.more;
    while (cursor) {
      const p = pageText(long, 10, cursor);
      all += p.text;
      cursor = p.more;
    }
    expect(all).toBe(long);
  });

  test("a snippet keeps the part around the first matching word", () => {
    const text = `${"前文".repeat(200)}青岛的酒店${"后文".repeat(200)}`;
    const s = snippet(text, "青岛", 40);
    expect(s).toContain("青岛");
    expect(s.startsWith("…")).toBe(true);
    expect(snippet("short", "x", 40)).toBe("short");
  });
});

describe("registry", () => {
  const records = {
    [`chat:message/${id(1)}`]: "hello",
    [`chat:message/${id(2)}`]: "world",
  };
  const registry = resolverRegistry(
    [scriptedResolver(["chat:message"], records)],
    { m: "chat:message" },
  );
  const opts = { scope: { conversation: "a" }, budget: 100 };

  test("full and short references; errors are values", async () => {
    expect(registry.owns(`chat:message/${id(1)}`)).toBe(true);
    expect(registry.owns("ledger:entry/1")).toBe(false);
    const short = registry.short(`chat:message/${id(1)}`);
    expect(short).toBe("m:0000000001");
    expect(await registry.resolve(short, opts)).toMatchObject({
      ok: true,
      card: { ref: `chat:message/${id(1)}`, text: "hello" },
    });
    expect(await registry.resolve("ledger:entry/1", opts)).toEqual({
      ok: false,
      error: "unknown_kind",
    });
    expect(await registry.resolve("not a ref", opts)).toEqual({
      ok: false,
      error: "not_a_ref",
    });
    expect(await registry.resolve("m:00000000ff", opts)).toEqual({
      ok: false,
      error: "not_found",
    });
  });

  test("an ambiguous short reference lists the candidates", async () => {
    const twins = resolverRegistry(
      [
        scriptedResolver(["chat:message"], {
          "chat:message/aa0000000001": "x",
          "chat:message/bb0000000001": "y",
        }),
      ],
      { m: "chat:message" },
    );
    expect(await twins.resolve("m:0000000001", opts)).toEqual({
      ok: false,
      error: "ambiguous",
      candidates: ["chat:message/aa0000000001", "chat:message/bb0000000001"],
    });
    expect(() =>
      resolverRegistry([
        scriptedResolver(["k:a"], {}),
        scriptedResolver(["k:a"], {}),
      ]),
    ).toThrow();
  });
});

describe("conversations", () => {
  resolverContract(test, () => ({
    resolver: conversationResolver({
      archive: archive(),
      kinds: ["chat:message"],
    }),
    known: [`chat:message/${id(1)}`, `chat:message/${id(4)}`],
  }));
  resolverContract(test, () => ({
    resolver: scriptedResolver(["k:doc"], {
      "k:doc/one": "a\nb\nc d e f g h i j k l m n o p",
    }),
    known: ["k:doc/one"],
  }));

  test("around a message, from all messages when the archive has no `around`", async () => {
    const a = archive();
    expect(
      (await messagesAround(a, "a", id(2), 1, 0)).map((m) => m.text),
    ).toEqual(["我们下周去海边，订青岛的酒店", "好的，青岛三晚"]);
    expect(await messagesAround(a, "a", "none", 1, 1)).toEqual([]);
  });

  test("tools: search this conversation or all, read around a hit, resolve a ref", async () => {
    const a = archive();
    const index = createMemoryIndex();
    await syncIndex(index, conversationCorpus(a));
    const tools = contextTools({
      registry: resolverRegistry(
        [conversationResolver({ archive: a, kinds: ["chat:message"] })],
        { m: "chat:message" },
      ),
      recall: { index, archive: a },
    });
    expect(tools.map((t) => t.name)).toEqual([
      "context_resolve",
      "context_search",
      "context_read",
    ]);
    const [resolve, search, read] = tools as [
      (typeof tools)[0],
      (typeof tools)[0],
      (typeof tools)[0],
    ];
    const call = async (tool: ContextTool, args: Record<string, unknown>) =>
      (await invoke(tool, args, { scope: { conversation: "b" } })).result;

    expect(await call(search, { query: "青岛" })).toEqual({
      ok: true,
      value: [],
    });
    const all = await call(search, {
      query: "青岛",
      scope: "all",
      sort: "time",
    });
    expect(all).toEqual({
      ok: true,
      value: [
        {
          ref: `chat:message/${id(2)}`,
          conversation: "a",
          from: "agent",
          at: "2026-12-24T10:02:00.000Z",
          text: "好的，青岛三晚",
        },
        {
          ref: `chat:message/${id(1)}`,
          conversation: "a",
          from: "person",
          at: "2026-12-24T10:01:00.000Z",
          text: "我们下周去海边，订青岛的酒店",
        },
      ],
    });
    const around = await call(read, {
      ref: `chat:message/${id(2)}`,
      before: 1,
      after: 1,
    });
    expect(
      around.ok &&
        (around.value as { messages: { text: string }[] }).messages.map(
          (m) => m.text,
        ),
    ).toEqual([
      "我们下周去海边，订青岛的酒店",
      "好的，青岛三晚",
      "顺便看一下天气",
    ]);
    expect(await call(resolve, { ref: "m:0000000004" })).toMatchObject({
      ok: true,
      value: { text: "整理账单", attrs: { conversation: "b" } },
    });
    expect(await call(resolve, {})).toMatchObject({
      ok: false,
      error: { code: "invalid_input", issues: [{ path: "ref" }] },
    });
    expect(await call(resolve, { ref: "m:9999999999" })).toMatchObject({
      ok: false,
      error: { code: "not_found" },
    });
    expect(await call(read, { ref: "chat:message/none" })).toMatchObject({
      ok: false,
      error: { code: "not_found" },
    });

    // Each call's facts: what it looked for and found, no text.
    const facts = async (tool: ContextTool, args: Record<string, unknown>) => {
      let got: unknown;
      await invoke(tool, args, {
        scope: { conversation: "b" },
        onEvent: (e) => {
          if (e.kind === "ended") got = e.facts;
        },
      });
      return got;
    };
    expect(
      await facts(search, { query: "青岛", scope: "all", sort: "time" }),
    ).toEqual({
      hits: 2,
      scope: "all",
      refs: [`chat:message/${id(2)}`, `chat:message/${id(1)}`],
    });
    expect(await facts(read, { ref: `chat:message/${id(2)}` })).toEqual({
      ref: `chat:message/${id(2)}`,
      found: true,
      messages: 3,
    });
    expect(await facts(resolve, { ref: "m:9999999999" })).toEqual({
      ref: "m:9999999999",
      found: false,
      reason: "not_found",
    });

    // A new message is found after the next sync.
    a.data.get("b")?.push(message("b", 6, "person", "青岛的发票也算进去"));
    await syncIndex(index, conversationCorpus(a));
    expect(
      ((await call(search, { query: "青岛" })) as { value: unknown[] }).value
        .length,
    ).toBe(1);
  });
});
