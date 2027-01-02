import { describe, expect, test } from "bun:test";
import { z } from "zod";
import {
  type CallInfo,
  type CatalogOptions,
  callClock,
  cutText,
  defineTool,
  denyNames,
  fail,
  fromStandard,
  holdWhen,
  holdWidening,
  invoke,
  MASK,
  ok,
  onlyEffects,
  redact,
  resultText,
  s,
  type Tool,
  type ToolEvent,
  ToolFailure,
  toolCatalog,
  toolDefaults,
  withField,
} from "../src/index.ts";
import { toolContract } from "../src/testkit.ts";

type Scope = { agent: string; script?: boolean };
const scope: Scope = { agent: "a1" };

const search = defineTool({
  name: "notes_search",
  title: "搜索笔记",
  description: "Search notes by words.",
  input: s.object({
    query: s.string({ min: 1 }).describe("words"),
    limit: s.integer({ min: 1, max: 50 }).optional(),
    filters: s
      .object({ tags: s.array(s.string(), { max: 5 }).optional() })
      .optional(),
    token: s.string().secret().optional(),
  }),
  effect: "read",
  idempotent: true,
  run: ({ query, limit }, ctx: { scope: Scope }) =>
    ok({ query, limit: limit ?? 10, agent: ctx.scope.agent }),
});

describe("schema", () => {
  test("JSON Schema out, strict checks in, issues by path", () => {
    expect(search.input.json()).toEqual({
      type: "object",
      properties: {
        query: { type: "string", minLength: 1, description: "words" },
        limit: { type: "integer", minimum: 1, maximum: 50 },
        filters: {
          type: "object",
          properties: {
            tags: { type: "array", items: { type: "string" }, maxItems: 5 },
          },
          additionalProperties: false,
        },
        token: { type: "string" },
      },
      required: ["query"],
      additionalProperties: false,
    });
    expect(search.input.check({ query: "a", limit: 3 })).toEqual({
      ok: true,
      value: { query: "a", limit: 3 },
    });
    expect(
      search.input.check({
        query: "",
        limit: "3",
        extra: 1,
        filters: { tags: [1] },
      }),
    ).toEqual({
      ok: false,
      issues: [
        { path: "extra", message: "unknown field" },
        { path: "query", message: "at least 1 characters" },
        { path: "limit", message: "expected a number, got string" },
        { path: "filters.tags[0]", message: "expected a string, got number" },
      ],
    });
    expect(s.enum(["a", "b"]).nullable().check(null)).toEqual({
      ok: true,
      value: null,
    });
    expect(s.integer().check(1.5)).toMatchObject({ ok: false });
  });

  test("fromStandard: a zod schema validates and prints the same way", () => {
    const input = fromStandard(
      z.strictObject({
        name: z.string().min(1),
        n: z.number().int().optional(),
      }),
    );
    expect(input.json()).toMatchObject({
      type: "object",
      required: ["name"],
      additionalProperties: false,
    });
    expect(input.check({ name: "x" })).toEqual({
      ok: true,
      value: { name: "x" },
    });
    const r = input.check({ name: "", n: 1.5 });
    expect(r.ok).toBe(false);
    expect(!r.ok && r.issues.map((i) => i.path).sort()).toEqual(["n", "name"]);
    expect(() => fromStandard(z.string())).toThrow();
  });

  test("secrets are masked, with token-shaped strings anywhere", () => {
    expect(
      redact(search.input, {
        query: "use sk-abcdefghijklmnop1234 now",
        token: "x",
        filters: { tags: ["a"] },
      }),
    ).toEqual({
      query: `use ${MASK} now`,
      token: MASK,
      filters: { tags: ["a"] },
    });
    const nested = s.object({
      items: s.array(s.object({ key: s.string().secret() })),
    });
    expect(redact(nested, { items: [{ key: "k1" }, { key: "k2" }] })).toEqual({
      items: [{ key: MASK }, { key: MASK }],
    });
  });

  test("definitions are checked", () => {
    const base = {
      description: "x",
      input: s.object({}),
      effect: "read" as const,
      run: () => ok(1),
    };
    expect(() => defineTool({ ...base, name: "bad name" })).toThrow();
    expect(() =>
      defineTool({ ...base, name: "x", description: " " }),
    ).toThrow();
    expect(() =>
      defineTool({ ...base, name: "x", description: "y".repeat(2001) }),
    ).toThrow();
  });
});

describe("calls", () => {
  test("a valid call runs with the scope; events are masked", async () => {
    const events: ToolEvent[] = [];
    const r = await invoke(
      search,
      { query: "海边", token: "secret" },
      { scope, onEvent: (e) => events.push(e), callId: "c1" },
    );
    expect(r.result).toEqual({
      ok: true,
      value: { query: "海边", limit: 10, agent: "a1" },
    });
    expect(r.text).toBe('{"query":"海边","limit":10,"agent":"a1"}');
    expect(events[0]).toMatchObject({
      kind: "started",
      id: "c1",
      tool: "notes_search",
      title: "搜索笔记",
      input: { query: "海边", token: MASK },
    });
    expect(events[1]).toMatchObject({ kind: "ended", id: "c1", outcome: "ok" });
  });

  test("errors are values: invalid input, thrown failures, crashes, timeouts, too large", async () => {
    const invalid = await invoke(search, { limit: 0 }, { scope });
    expect(invalid.result).toMatchObject({
      ok: false,
      error: { code: "invalid_input", retry: "fix_input" },
    });
    expect(JSON.parse(invalid.text).error.issues).toHaveLength(2);

    const mk = (run: () => unknown, extra = {}) =>
      defineTool({
        name: "t",
        description: "d",
        input: s.object({}),
        effect: "write",
        run: run as never,
        ...extra,
      });
    expect(
      (
        await invoke(
          mk(() => {
            throw new ToolFailure("conflict", "changed meanwhile");
          }),
          {},
          { scope },
        )
      ).result,
    ).toEqual({
      ok: false,
      error: {
        code: "conflict",
        message: "changed meanwhile",
        retry: "fix_input",
      },
    });
    expect(
      (
        await invoke(
          mk(() => {
            throw new Error("boom");
          }),
          {},
          { scope },
        )
      ).result,
    ).toMatchObject({
      ok: false,
      error: { code: "internal", message: "boom", retry: "never" },
    });
    const slow = mk(() => new Promise((r) => setTimeout(() => r(ok(1)), 200)), {
      timeoutMs: 10,
    });
    expect((await invoke(slow, {}, { scope })).result).toMatchObject({
      ok: false,
      error: { code: "timeout", retry: "later" },
    });
    const ac = new AbortController();
    const p = invoke(slow, {}, { scope, signal: ac.signal });
    ac.abort();
    expect((await p).result).toMatchObject({
      ok: false,
      error: { code: "cancelled" },
    });
    expect(resultText(fail("not_found", "x"))).toBe(
      '{"error":{"code":"not_found","message":"x","retry":"fix_input"}}',
    );
  });

  test("policies: deny by name, effects in scripts, holds answered by the host", async () => {
    const write = defineTool({
      name: "notes_write",
      description: "d",
      input: s.object({}),
      effect: "write",
      run: () => ok("done"),
    });
    const send = defineTool({
      name: "mail_send",
      description: "d",
      input: s.object({}),
      effect: "write",
      external: true,
      run: () => ok("sent"),
    });
    const policies = [
      denyNames<Scope>([{ match: /^admin_/, reason: "not for agents" }]),
      onlyEffects<Scope>({
        effects: ["read"],
        when: (sc) => sc.script === true,
        reason: "scripts only read",
      }),
      holdWhen<Scope>({
        match: (t) => t.external === true,
        reason: "sending needs the owner's yes",
      }),
    ];
    const admin = defineTool({
      name: "admin_reset",
      description: "d",
      input: s.object({}),
      effect: "destructive",
      run: () => ok(1),
    });
    expect((await invoke(admin, {}, { scope, policies })).result).toMatchObject(
      { ok: false, error: { code: "denied", message: "not for agents" } },
    );
    expect(
      (
        await invoke(
          write,
          {},
          { scope: { agent: "a", script: true }, policies },
        )
      ).result,
    ).toMatchObject({ ok: false, error: { code: "denied" } });
    expect((await invoke(write, {}, { scope, policies })).result).toEqual({
      ok: true,
      value: "done",
    });
    expect((await invoke(send, {}, { scope, policies })).result).toMatchObject({
      ok: false,
      error: { code: "held", retry: "later" },
    });
    const asked: CallInfo[] = [];
    const yes = await invoke(
      send,
      {},
      {
        scope,
        policies,
        ask: async (r) => {
          asked.push(r.call);
          return "allow";
        },
      },
    );
    expect(yes.result).toEqual({ ok: true, value: "sent" });
    expect(asked.map((c) => c.tool)).toEqual(["mail_send"]);
    expect(
      (await invoke(send, {}, { scope, policies, ask: async () => "deny" }))
        .result,
    ).toMatchObject({ ok: false, error: { code: "denied" } });
    expect(
      (await invoke(send, {}, { scope, policies, ask: async () => "pending" }))
        .result,
    ).toMatchObject({ ok: false, error: { code: "held" } });
  });
});

describe("catalog", () => {
  const tools = Array.from({ length: 30 }, (_, i) =>
    defineTool({
      name: `domain${i}_item_list`,
      title: i === 7 ? "列出账单" : `列表 ${i}`,
      description:
        i === 7
          ? "List ledger entries. Filters by month."
          : `List things of kind ${i}.`,
      input: s.object({ month: s.string().optional() }),
      effect: "read",
      run: () => ok(i),
    }),
  );
  const secretWrite = defineTool({
    name: "admin_wipe",
    description: "Wipe.",
    input: s.object({}),
    effect: "destructive",
    run: () => ok("wiped"),
  });
  const catalog = toolCatalog<Scope>({
    always: [search as never],
    discover: [...tools, secretWrite] as never,
  });
  const [, searchTool, describeTool, callTool] = catalog.tools();

  test("search ranks and carries schemas within budget; describe; call goes through the pipeline", async () => {
    expect(catalog.tools().map((t) => t.name)).toEqual([
      "notes_search",
      "tools_search",
      "tool_describe",
      "tool_call",
    ]);
    const found = await invoke(
      searchTool as never,
      { query: "账单" },
      { scope },
    );
    const value = (
      found.result as {
        value: { tools: { name: string }[]; schemas: Record<string, unknown> };
      }
    ).value;
    expect(value.tools[0]?.name).toBe("domain7_item_list");
    expect(Object.keys(value.schemas)).toContain("domain7_item_list");
    const all = await invoke(searchTool as never, {}, { scope });
    expect(
      (all.result as { value: { tools: unknown[] } }).value.tools.length,
    ).toBe(25);
    expect(
      (
        await invoke(
          describeTool as never,
          { name: "domain7_item_list" },
          { scope },
        )
      ).result,
    ).toMatchObject({
      ok: true,
      value: {
        name: "domain7_item_list",
        summary: "List ledger entries.",
        inputSchema: { type: "object" },
      },
    });
    const events: ToolEvent[] = [];
    const policies = [denyNames<Scope>([{ match: /^admin_/, reason: "no" }])];
    const r = await invoke(
      callTool as never,
      { name: "domain7_item_list", input: { month: "2026-12" } },
      { scope, policies, onEvent: (e) => events.push(e) },
    );
    expect(r.result).toEqual({ ok: true, value: 7 });
    expect(
      events
        .filter((e) => e.kind === "started")
        .map((e) => [e.tool, e.parent ?? null]),
    ).toEqual([
      ["tool_call", null],
      ["domain7_item_list", events[0]?.id ?? null],
    ]);
    expect(
      (
        await invoke(
          callTool as never,
          { name: "admin_wipe" },
          { scope, policies },
        )
      ).result,
    ).toMatchObject({ ok: false, error: { code: "denied" } });
    expect(
      (
        await invoke(
          callTool as never,
          { name: "domain7_item_list", input: { month: 1 } },
          { scope },
        )
      ).result,
    ).toMatchObject({
      ok: false,
      error: { code: "invalid_input" },
    });
    expect(
      (await invoke(callTool as never, { name: "nope" }, { scope })).result,
    ).toMatchObject({ ok: false, error: { code: "not_found" } });
  });

  describe("domains", () => {
    const tool = (
      name: string,
      chars = 10,
      effect: "read" | "write" = "read",
    ) =>
      defineTool({
        name,
        description: `Does ${name}. And more about it.`,
        input: s.object({ q: s.string().describe("d".repeat(chars)) }),
        effect,
        run: ({ q }) => ok(`${name}:${q}`),
      });
    const make = (o: Partial<CatalogOptions<Scope>> = {}) => {
      const cat = toolCatalog<Scope>({
        discover: [tool("loose")] as never,
        domains: [
          {
            name: "mail",
            about: "Mail of one account. Read it all.",
            tools: [tool("mail_list"), tool("mail_send", 10, "write")] as never,
          },
          { name: "empty", tools: [] },
        ],
        ...o,
      });
      const call = async (name: string, input: unknown, extra: object = {}) => {
        const t = cat.tools().find((x) => x.name === name);
        if (!t) throw new Error(`no ${name}`);
        return invoke(t as never, input, { scope, ...extra });
      };
      return { cat, call };
    };
    type Opened = {
      tools: { name: string; summary?: string; inputSchema?: unknown }[];
      more?: number;
    };

    test("the list has names, a sentence and counts; opening one gives every schema", async () => {
      const { cat, call } = make();
      expect(cat.domains()).toEqual([
        { name: "mail", about: "Mail of one account.", tools: 2 },
      ]);
      const events: ToolEvent[] = [];
      const r = await call(
        "domain_open",
        { name: "mail" },
        { onEvent: (e: ToolEvent) => events.push(e) },
      );
      expect(r.result).toMatchObject({
        ok: true,
        value: {
          domain: "mail",
          tools: [
            {
              name: "mail_list",
              effect: "read",
              description: "Does mail_list. And more about it.",
              inputSchema: { type: "object", required: ["q"] },
            },
            { name: "mail_send", effect: "write" },
          ],
        },
      });
      expect(events.at(-1)).toMatchObject({
        facts: { name: "mail", found: true, tools: 2, schemas: 2 },
      });
      for (const name of ["empty", "nope"])
        expect((await call("domain_open", { name })).result).toMatchObject({
          error: {
            code: "not_found",
            message: expect.stringContaining("mail"),
          },
        });
      expect(
        (await call("tools_search", { query: "mail_list" })).result,
      ).toMatchObject({
        value: { tools: [{ name: "mail_list", domain: "mail" }] },
      });
    });

    test("a domain's instructions are given when it is opened; the list has a sentence", async () => {
      const mail = {
        name: "mail",
        instructions: " Search before you list. Then open one.\nMore. ",
        tools: [tool("mail_list")] as never,
      };
      const { cat, call } = make({
        domains: [mail, { ...mail, name: "post", about: "Post. All of it." }],
      });
      expect(cat.domains()).toEqual([
        { name: "mail", about: "Search before you list.", tools: 1 },
        { name: "post", about: "Post.", tools: 1 },
      ]);
      const r = await call("domain_open", { name: "mail" });
      expect((r.result as { value: unknown }).value).toMatchObject({
        domain: "mail",
        instructions: "Search before you list. Then open one.\nMore.",
        tools: [{ name: "mail_list", inputSchema: { type: "object" } }],
      });
      cat.setDomains([{ ...mail, instructions: "Other." }]);
      expect(
        (await call("domain_open", { name: "mail" })).result,
      ).toMatchObject({ value: { instructions: "Other." } });
    });

    test("instructions take at most half the budget, and leave the tools' names", async () => {
      for (const instructions of ["w ".repeat(5_000), '"\n'.repeat(5_000)]) {
        const { call } = make({
          domains: [
            {
              name: "big",
              instructions,
              tools: Array.from({ length: 8 }, (_, i) =>
                tool(`t${i}`, 400),
              ) as never,
            },
          ],
          domainBudget: 2_000,
        });
        const r = await call("domain_open", { name: "big" });
        expect(r.text.length).toBeLessThanOrEqual(2_000);
        const v = (r.result as { value: Opened & { instructions: string } })
          .value;
        expect(v.instructions).toEndWith("…");
        const size = JSON.stringify(v.instructions).length;
        expect(size).toBeLessThanOrEqual(1_000);
        expect(size).toBeGreaterThan(800);
        expect(v.tools).toHaveLength(8);
        expect(v.tools[0]?.summary).toBeDefined();
      }
    });

    test("over the budget schemas are left out, never cut, and tool_describe has them", async () => {
      const tools = [tool("a", 300), tool("b", 3_000), tool("c", 300)] as never;
      const { call } = make({
        domains: [{ name: "big", tools }],
        domainBudget: 1_500,
      });
      const r = await call("domain_open", { name: "big" });
      expect(r.text.length).toBeLessThanOrEqual(1_500);
      const v = (r.result as { value: Opened }).value;
      expect(v.tools.map((t) => [t.name, t.inputSchema !== undefined])).toEqual(
        [
          ["a", true],
          ["b", false],
          ["c", true],
        ],
      );
      expect(v.tools[1]?.summary).toBe("Does b.");
      expect((await call("tool_describe", { name: "b" })).result).toMatchObject(
        {
          value: { inputSchema: { type: "object" } },
        },
      );
    });

    test("a domain too large for its sentences has names, then a count", async () => {
      const many = (n: number) => [
        {
          name: "big",
          tools: Array.from({ length: n }, (_, i) => tool(`t${i}`)) as never,
        },
      ];
      const open = async (n: number) => {
        const r = await make({
          domains: many(n),
          domainBudget: 1_000,
        }).call("domain_open", { name: "big" });
        expect(r.text.length).toBeLessThanOrEqual(1_000);
        return (r.result as { value: Opened }).value;
      };
      const names = await open(40);
      expect(names.tools).toHaveLength(40);
      expect(names.more).toBeUndefined();
      const cut = await open(500);
      expect(cut.tools.length + (cut.more ?? 0)).toBe(500);
      expect(cut.more).toBeGreaterThan(0);
      // By default even hundreds of tools fit the call.
      const r = await make({ domains: many(900) }).call("domain_open", {
        name: "big",
      });
      expect(r.result.ok).toBe(true);
    });

    test("a tool of a domain is called and refused by itself; opening asks nothing of it", async () => {
      const { call } = make();
      const policies = [
        denyNames<Scope>([{ match: /^mail_send$/, reason: "no" }]),
      ];
      expect(
        (await call("domain_open", { name: "mail" }, { policies })).result.ok,
      ).toBe(true);
      const run = (name: string) =>
        call("tool_call", { name, input: { q: "1" } }, { policies });
      expect((await run("mail_list")).result).toMatchObject({
        value: "mail_list:1",
      });
      expect((await run("mail_send")).result).toMatchObject({
        error: { code: "denied" },
      });
      expect((await run("loose")).result.ok).toBe(true);
    });

    test("domains come and go; without any given there is no tool to open one", async () => {
      const { cat, call } = make({ domains: [] });
      expect(cat.tools().map((t) => t.name)).toContain("domain_open");
      expect(cat.domains()).toEqual([]);
      cat.setDomains([{ name: "x", tools: [tool("x_a")] as never }]);
      expect(cat.domains()).toEqual([{ name: "x", tools: 1 }]);
      expect(
        (await call("tool_call", { name: "x_a", input: { q: "" } })).result.ok,
      ).toBe(true);
      expect(() =>
        cat.setDomains([
          { name: "x", tools: [] },
          { name: "x", tools: [] },
        ]),
      ).toThrow("two domains are named x");
      const flat = toolCatalog<Scope>({ discover: [] });
      expect(flat.tools().map((t) => t.name)).not.toContain("domain_open");
      expect(() => flat.setDomains([])).toThrow("without domains");
    });
  });

  test("a search with long entries and big schemas still fits the call's limit", async () => {
    const big = Array.from({ length: 30 }, (_, i) =>
      defineTool({
        name: `wide${i}_${"x".repeat(50)}`,
        title: "t".repeat(100),
        description: `${"w".repeat(199)}.`,
        input: s.object({
          q: s.string().describe("d".repeat(7_000)),
        }),
        effect: "read",
        run: () => ok(i),
      }),
    );
    const [first] = toolCatalog<Scope>({ discover: big as never }).tools();
    const r = await invoke(first as never, {}, { scope });
    expect(r.result.ok).toBe(true);
    expect(r.text.length).toBeLessThanOrEqual(24_000);
  });
});

describe("oar binding", () => {});

describe("tool contract", () => {
  toolContract(test, () => ({
    tool: search,
    scope,
    valid: [{ query: "x" }, { query: "y", limit: 50 }],
    invalid: [{}, { query: "x", limit: 51 }],
  }));
});

describe("types", () => {
  test("a tool's input is typed from its schema", async () => {
    const t = defineTool({
      name: "typed",
      description: "typed input",
      input: s.object({ title: s.string(), n: s.integer().optional() }),
      effect: "read",
      run: (input) => {
        const title: string = input.title;
        const n: number | undefined = input.n;
        // @ts-expect-error: not in the schema
        void input.other;
        return ok({ title, n });
      },
    });
    expect(
      (await invoke(t, { title: "a" }, { scope: {} })).result,
    ).toMatchObject({
      ok: true,
    });
  });
});

describe("holds", () => {
  const send = defineTool({
    name: "send",
    description: "d",
    input: s.object({}),
    effect: "write",
    run: () => ok("sent"),
  });
  test("a hold says what a lasting grant is limited to; one that cannot say is asked every time", async () => {
    const asked: unknown[] = [];
    const t = defineTool({
      name: "put",
      description: "Put.",
      input: s.object({}),
      effect: "write",
      run: () => ok(null),
    });
    const go = (scope: { place?: string }, everyTime = false) =>
      invoke(
        t,
        {},
        {
          scope,
          policies: [
            holdWhen<{ place?: string }>({
              match: () => true,
              reason: "each place",
              everyTime,
              onlyFor: (x) => x.place,
            }),
          ],
          ask: async ({ onlyFor, everyTime }) => {
            asked.push({ onlyFor, everyTime });
            return "allow";
          },
        },
      );
    await go({ place: "a" });
    await go({});
    await go({ place: "" });
    await go({ place: "a" }, true);
    const each = { onlyFor: undefined, everyTime: true };
    expect(asked).toEqual([
      { onlyFor: "a", everyTime: undefined },
      each,
      each,
      each,
    ]);
    // A policy's own hold: all of these name nothing. Without the key it is not limited.
    asked.length = 0;
    for (const hold of [
      { onlyFor: null },
      { onlyFor: "" },
      { onlyFor: undefined },
      {},
    ])
      await invoke(
        t,
        {},
        {
          scope: {},
          policies: [
            { id: "own", before: () => ({ hold: { reason: "r", ...hold } }) },
          ],
          ask: async ({ onlyFor, everyTime }) => {
            asked.push({ onlyFor, everyTime });
            return "allow";
          },
        },
      );
    expect(asked).toEqual([
      each,
      each,
      each,
      { onlyFor: undefined, everyTime: undefined },
    ]);
  });

  test("a deny anywhere wins over a hold before it; the pending text is what the model reads; everyTime reaches the ask", async () => {
    const asked: unknown[] = [];
    const ask = async (r: { everyTime?: true }) => {
      asked.push(r.everyTime);
      return { pending: "asked a person" };
    };
    const hold = holdWhen<object>({
      match: () => true,
      reason: "confirm",
      everyTime: true,
    });
    const deny = denyNames<object>([{ match: /send/, reason: "no sending" }]);
    expect(
      (await invoke(send, {}, { scope: {}, policies: [hold, deny], ask }))
        .result,
    ).toMatchObject({
      ok: false,
      error: { code: "denied", message: "no sending" },
    });
    expect(asked).toEqual([]);
    const out = await invoke(send, {}, { scope: {}, policies: [hold], ask });
    expect(out.result).toMatchObject({
      ok: false,
      error: { code: "held", message: "asked a person", retry: "later" },
    });
    expect(asked).toEqual([true]);
  });
});

describe("ended events", () => {
  test("facts, issue paths, retry and the size limit come with the end", async () => {
    const write = defineTool({
      name: "doc_write",
      description: "d",
      input: s.object({ key: s.string(), body: s.string() }),
      effect: "write",
      maxChars: 500,
      observe: (input: { key: string }, r) =>
        r.ok ? { key: input.key, version: 3 } : undefined,
      run: () => ok({ version: 3 }),
    });
    const events: ToolEvent[] = [];
    const onEvent = (e: ToolEvent) => events.push(e);
    await invoke(write, { key: "a.md", body: "x" }, { scope: {}, onEvent });
    expect(events[1]).toMatchObject({
      kind: "ended",
      outcome: "ok",
      maxChars: 500,
      facts: { key: "a.md", version: 3 },
    });
    expect(events[1]).not.toHaveProperty("retry");
    events.length = 0;
    await invoke(write, { key: 1 }, { scope: {}, onEvent });
    expect(events[1]).toMatchObject({
      outcome: "invalid_input",
      retry: "fix_input",
      issues: ["key", "body"],
    });
    expect(events[1]).not.toHaveProperty("facts");
  });

  test("a throwing observe gives no facts and does not change the call", async () => {
    const t = defineTool({
      name: "t",
      description: "d",
      input: s.object({}),
      effect: "read",
      observe: () => {
        throw new Error("boom");
      },
      run: () => ok("fine"),
    });
    const events: ToolEvent[] = [];
    const r = await invoke(
      t,
      {},
      { scope: {}, onEvent: (e) => events.push(e) },
    );
    expect(r.result.ok).toBe(true);
    expect(events[1]).not.toHaveProperty("facts");
  });

  test("the policy that denied or held, and what the ask answered", async () => {
    const send = defineTool({
      name: "send",
      description: "d",
      input: s.object({}),
      effect: "write",
      run: () => ok("sent"),
    });
    const hold = holdWhen<object>({ match: () => true, reason: "confirm" });
    const deny = denyNames<object>([{ match: /send/, reason: "no" }]);
    const ends = async (o: Parameters<typeof invoke<object>>[2]) => {
      const events: ToolEvent[] = [];
      await invoke(send, {}, { ...o, onEvent: (e) => events.push(e) });
      return events[1];
    };
    expect(await ends({ scope: {}, policies: [deny] })).toMatchObject({
      outcome: "denied",
      policy: deny.id,
    });
    expect(await ends({ scope: {}, policies: [hold] })).toMatchObject({
      outcome: "held",
      policy: hold.id,
    });
    const allowed = await ends({
      scope: {},
      policies: [hold],
      ask: async () => "allow",
    });
    expect(allowed).toMatchObject({ outcome: "ok", asked: "allow" });
    expect(allowed).not.toHaveProperty("policy");
    expect(
      await ends({ scope: {}, policies: [hold], ask: async () => "pending" }),
    ).toMatchObject({ outcome: "held", asked: "pending", policy: hold.id });
    expect(
      await ends({ scope: {}, policies: [hold], ask: async () => "deny" }),
    ).toMatchObject({ outcome: "denied", asked: "deny", policy: hold.id });
  });

  test("catalog calls say what they found", async () => {
    const hidden = defineTool({
      name: "weather_now",
      description: "The weather now.",
      input: s.object({}),
      effect: "read",
      run: () => ok("sunny"),
    });
    const cat = toolCatalog<object>({ discover: [hidden] });
    const [searchTool, describeTool, callTool] = cat.tools() as [
      (typeof cat.tools extends () => infer T ? T : never)[number],
      (typeof cat.tools extends () => infer T ? T : never)[number],
      (typeof cat.tools extends () => infer T ? T : never)[number],
    ];
    const events: ToolEvent[] = [];
    const onEvent = (e: ToolEvent) => events.push(e);
    await invoke(searchTool, { query: "weather" }, { scope: {}, onEvent });
    await invoke(describeTool, { name: "nope" }, { scope: {}, onEvent });
    await invoke(callTool, { name: "weather_now" }, { scope: {}, onEvent });
    const ended = events.filter((e) => e.kind === "ended");
    expect(ended[0]).toMatchObject({
      facts: { hits: 1, names: ["weather_now"], schemas: ["weather_now"] },
    });
    expect(ended[1]).toMatchObject({ facts: { name: "nope", found: false } });
    // The inner call ends first, under the outer one.
    expect(ended[2]).toMatchObject({
      tool: "weather_now",
      parent: ended[3]?.id,
    });
    expect(ended[3]).toMatchObject({
      tool: "tool_call",
      facts: { name: "weather_now", found: true },
    });
  });
});

describe("holdWidening", () => {
  const tool = (leeway?: Tool<object>["leeway"]) =>
    defineTool({
      name: "set",
      description: "Set it.",
      input: s.object({ n: s.integer() }),
      effect: "write",
      ...(leeway ? { leeway } : {}),
      run: ({ n }) => ok({ n }, `set ${n}`),
    }) as Tool<object>;
  const go = async (
    leeway: Tool<object>["leeway"],
    n = 1,
    o: Parameters<typeof holdWidening>[0] = {},
  ) => {
    const asked: unknown[] = [];
    const out = await invoke(
      tool(leeway),
      { n },
      {
        scope: {},
        policies: [holdWidening<object>(o)],
        ask: async ({ reason, everyTime, apply, raw }) => {
          asked.push({ reason, everyTime, apply, raw });
          return "pending";
        },
      },
    );
    return { code: out.result.ok ? "ok" : out.result.error.code, asked };
  };

  test("holds what widens, every time; what narrows or says nothing passes", async () => {
    expect(await go(undefined)).toEqual({ code: "ok", asked: [] });
    expect(await go("narrows")).toEqual({ code: "ok", asked: [] });
    expect(await go("widens")).toEqual({
      code: "held",
      asked: [
        {
          reason: toolDefaults.holdWidening.reason,
          everyTime: true,
          apply: undefined,
          raw: { n: 1 },
        },
      ],
    });
  });

  test("by the input, present values included; one that cannot tell lets nothing through", async () => {
    const raise = async (i: { n: number }) =>
      i.n > 10
        ? ("widens" as const)
        : i.n < 10
          ? ("narrows" as const)
          : undefined;
    expect((await go(raise, 9)).code).toBe("ok");
    expect((await go(raise, 10)).code).toBe("ok");
    expect((await go(raise, 11)).code).toBe("held");
    const broken = () => {
      throw new Error("no store");
    };
    expect(await go(broken)).toEqual({ code: "internal", asked: [] });
  });

  test("its reason and `apply` are the host's; `holdWhen` takes `apply` too", async () => {
    const r = await go("widens", 1, { reason: "ask", apply: "on_answer" });
    expect(r.asked).toMatchObject([{ reason: "ask", apply: "on_answer" }]);
    const p = holdWhen<object>({
      match: () => true,
      reason: "confirm",
      apply: "on_answer",
    });
    expect(
      await p.before?.({ id: "c", tool: "set", input: {} }, tool(), {}),
    ).toEqual({ hold: { reason: "confirm", apply: "on_answer" } });
  });
});

test("several holds: each is asked, the later ones as further holds of the call", async () => {
  const seen: unknown[] = [];
  const t = defineTool({
    name: "t",
    description: "T.",
    input: s.object({}),
    effect: "write",
    run: () => ok(null, "ran"),
  });
  const hold = (reason: string) => holdWhen({ match: () => true, reason });
  const out = await invoke(
    t,
    {},
    {
      scope: undefined,
      policies: [hold("one"), hold("two")],
      ask: async ({ reason, further }) => {
        seen.push([reason, further]);
        return "allow";
      },
    },
  );
  expect(out.text).toBe("ran");
  expect(seen).toEqual([
    ["one", undefined],
    ["two", true],
  ]);
});

describe("a call that waits for something not its own", () => {
  const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const waiting = (pausedMs: number, thenMs: number) =>
    defineTool({
      name: "waits",
      description: "Waits.",
      input: s.object({}),
      effect: "read",
      timeoutMs: 60,
      run: async (_, ctx) => {
        // Two at once: until the last is over.
        const both = [ctx.pause?.(), ctx.pause?.()];
        await wait(pausedMs / 2);
        both[0]?.();
        both[0]?.();
        await wait(pausedMs / 2);
        both[1]?.();
        await wait(thenMs);
        return ok("done");
      },
    });

  test("its time stands still meanwhile, and goes on after", async () => {
    const [fine, late] = await Promise.all([
      invoke(waiting(200, 0), {}, { scope: {} }),
      invoke(waiting(100, 300), {}, { scope: {} }),
    ]);
    expect(fine.result.ok).toBe(true);
    expect(late.result).toMatchObject({
      ok: false,
      error: { code: "timeout" },
    });
  });

  test("so does that of the call it was made in", async () => {
    const outer = defineTool({
      name: "outer",
      description: "Calls another.",
      input: s.object({}),
      effect: "read",
      timeoutMs: 90,
      dispatches: true,
      run: (_, ctx) => ctx.invoke(waiting(250, 0), {}),
    });
    expect((await invoke(outer, {}, { scope: {} })).result.ok).toBe(true);
  });

  test("the clock: what is left does not shrink while it stands; stopped, it never ends", async () => {
    let ended = 0;
    const clock = callClock(50, () => ended++);
    const go = clock.pause();
    const left = clock.left();
    await wait(80);
    expect(clock.left()).toBe(left);
    clock.stop();
    go();
    await wait(80);
    expect(ended).toBe(0);
  });
});

describe("a call's own scope", () => {
  type At = { agent: string; at?: string };
  const places = ["north", "south"];
  const base = defineTool({
    name: "put",
    description: "Puts it there.",
    input: s.object({ text: s.string() }),
    effect: "write",
    run: (i, c: { scope: At }) => ok({ ...i, at: c.scope.at ?? null }),
  });
  /** `base`, with an input that says which place a call is for. */
  const placed = (o: { json?: boolean; seen?: unknown[] } = {}) =>
    ({
      ...base,
      input: withField(base.input, {
        name: "place",
        json: () =>
          o.json === false ? undefined : { type: "string", enum: places },
        required: () => true,
        check: (v) =>
          places.includes(v as string)
            ? { ok: true, value: v }
            : { ok: false, issues: [{ path: "", message: "no such place" }] },
      }),
      scopeFor: (i: { place: string }, scope: At) => {
        if (i.place === "south") throw new ToolFailure("denied", "closed");
        return { ...scope, at: i.place };
      },
      observe: (_i: unknown, _r: unknown, scope: At) => {
        o.seen?.push(["observe", scope.at]);
        return { at: scope.at };
      },
      run: ({ place: _, ...i }: { place: string; text: string }, c) =>
        base.run(i, c),
    }) as Tool<At>;

  test("a field added to a schema is printed first, checked with it, and never reaches it", () => {
    const { input } = placed();
    expect(input.json()).toEqual({
      ...base.input.json(),
      properties: {
        place: { type: "string", enum: places },
        text: { type: "string" },
      },
      required: ["place", "text"],
    });
    expect(input.check({ place: "north", text: "x" })).toEqual({
      ok: true,
      value: { place: "north", text: "x" },
    });
    // Both say what is wrong.
    const bad = input.check({ place: "west", more: 1 });
    expect(bad.ok ? [] : bad.issues.map((i) => i.path).sort()).toEqual([
      "more",
      "place",
      "text",
    ]);
    expect(input.check("x").ok).toBe(false);
    // Not printed now: the schema is as it was.
    expect(placed({ json: false }).input.json()).toEqual(base.input.json());
  });

  test("the policies, the ask, the handler, the calls it makes and `observe` have it", async () => {
    const seen: unknown[] = [];
    const inner = defineTool({
      name: "inner",
      description: "Called by it.",
      input: s.object({}),
      effect: "read",
      run: (_i, c: { scope: At }) => {
        seen.push(["inner", c.scope.at]);
        return ok(null);
      },
    });
    const tool = placed({ seen });
    const facts: unknown[] = [];
    const out = await invoke<At>(
      {
        ...tool,
        run: async (i, c) => {
          await c.invoke(inner as Tool<At>, {});
          return tool.run(i, c);
        },
      },
      { place: "north", text: "x" },
      {
        scope: { agent: "a" },
        policies: [
          {
            id: "p",
            before: (call, _t, scope) => {
              seen.push(["before", call.tool, scope.at]);
              return call.tool === "put"
                ? { hold: { reason: "sure?" } }
                : { allow: true };
            },
            after: (call, _t, scope) => {
              seen.push(["after", call.tool, scope.at]);
            },
          },
        ],
        ask: async (r) => {
          seen.push(["ask", r.scope.at]);
          return "allow";
        },
        onEvent: (e) => {
          if (e.kind === "ended" && e.facts) facts.push(e.facts);
        },
      },
    );
    expect(out.result).toMatchObject({ value: { text: "x", at: "north" } });
    expect(seen).toEqual([
      ["before", "put", "north"],
      ["ask", "north"],
      ["before", "inner", "north"],
      ["inner", "north"],
      ["after", "inner", "north"],
      ["after", "put", "north"],
      ["observe", "north"],
    ]);
    expect(facts).toEqual([{ at: "north" }]);
  });

  test("one that cannot be found fails the call before anyone is asked", async () => {
    let asked = 0;
    const call = (tool: Tool<At>) =>
      invoke<At>(
        tool,
        { place: "south", text: "x" },
        {
          scope: { agent: "a" },
          policies: [
            { id: "p", before: () => ({ hold: { reason: "sure?" } }) },
          ],
          ask: async () => {
            asked++;
            return "allow";
          },
        },
      );
    expect((await call(placed())).result).toMatchObject({
      error: { code: "denied", message: "closed" },
    });
    expect(
      (
        await call({
          ...placed(),
          scopeFor: () => {
            throw new Error("broke");
          },
        })
      ).result,
    ).toMatchObject({ error: { code: "internal" } });
    expect(asked).toBe(0);
  });
});

describe("a result longer than maxChars", () => {
  const scope = {};
  const long = `${"line\n".repeat(400)}${"y".repeat(2000)}`;
  const big = defineTool({
    name: "big",
    description: "Gives a long text.",
    input: s.object({}),
    effect: "read",
    maxChars: 1000,
    run: () => ok({ long }),
  });
  const whole = JSON.stringify({ long });

  test("is cut, not failed, and kept whole where the host says", async () => {
    const kept: { text: string; tool: string }[] = [];
    const events: ToolEvent[] = [];
    const r = await invoke(
      big,
      {},
      {
        scope,
        spill: ({ text, call }) => {
          kept.push({ text, tool: call.tool });
          return "/tmp/x/big.json";
        },
        onEvent: (e) => events.push(e),
      },
    );
    expect(r.result.ok).toBe(true);
    expect(r.text.length).toBeLessThanOrEqual(1000);
    expect(whole.startsWith(r.text.slice(0, r.text.indexOf("\n\n[cut:")))).toBe(
      true,
    );
    expect(r.text).toContain(`the result is ${whole.length} characters`);
    expect(r.text).toContain("/tmp/x/big.json");
    expect(kept).toEqual([{ text: whole, tool: "big" }]);
    expect(events.at(-1)).toMatchObject({
      kind: "ended",
      outcome: "ok",
      chars: r.text.length,
      cut: { chars: whole.length, at: "/tmp/x/big.json" },
    });
  });

  test("without a place, or when keeping fails, the start alone, and asking for less", async () => {
    for (const spill of [
      undefined,
      () => null,
      () => {
        throw new Error("disk");
      },
    ]) {
      const events: ToolEvent[] = [];
      const r = await invoke(
        big,
        {},
        {
          scope,
          ...(spill ? { spill } : {}),
          onEvent: (e) => events.push(e),
        },
      );
      expect(r.result.ok).toBe(true);
      expect(r.text.length).toBeLessThanOrEqual(1000);
      expect(r.text).toContain("the rest is not kept. Ask for less");
      expect(events.at(-1)).toMatchObject({ cut: { chars: whole.length } });
      expect((events.at(-1) as { cut: object }).cut).not.toHaveProperty("at");
    }
  });

  test("a call made inside another is not cut: the outer one is, once", async () => {
    const kept: string[] = [];
    const outer = defineTool({
      name: "outer",
      description: "Runs big.",
      input: s.object({}),
      effect: "read",
      dispatches: true,
      maxChars: 1000,
      run: (_i, ctx) => ctx.invoke(big, {}),
    });
    const events: ToolEvent[] = [];
    const r = await invoke(
      outer,
      {},
      {
        scope,
        spill: ({ call }) => {
          kept.push(call.tool);
          return "/tmp/x/outer.json";
        },
        onEvent: (e) => events.push(e),
      },
    );
    expect(kept).toEqual(["outer"]);
    expect(r.text.length).toBeLessThanOrEqual(1000);
    const ended = events.filter((e) => e.kind === "ended");
    expect(ended.map((e) => [e.tool, "cut" in e])).toEqual([
      ["big", false],
      ["outer", true],
    ]);
  });

  test("the start ends at a line when one is near, and never inside a surrogate pair", () => {
    const lines = cutText("a\n".repeat(1000), 500, null);
    expect(lines.length).toBeLessThanOrEqual(500);
    expect(lines.slice(0, lines.indexOf("\n\n[cut:"))).toMatch(/^(a\n)*a$/);
    const emoji = "😀".repeat(1000);
    for (let max = 300; max < 310; max++) {
      const t = cutText(emoji, max, null);
      const head = t.slice(0, t.indexOf("\n\n[cut:"));
      expect(head.length % 2).toBe(0);
      expect(t.length).toBeLessThanOrEqual(max);
    }
  });
});
