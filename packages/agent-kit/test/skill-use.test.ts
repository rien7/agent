import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createInbox,
  createMemoryStore,
  type Stream,
} from "@rien7/agent-inbox";
import { defineTool, ok, s } from "@rien7/agent-tools";
import { loadPlugin } from "../src/external.ts";
import {
  type AgentOptions,
  checkSkill,
  combineSkills,
  createAgent,
  fillSkill,
  inboxScope,
  inlineSkills,
  kitDefaults,
  matchesPath,
  onList,
  parseSkillMd,
  type SkillInput,
  type SkillSource,
  skillDoc,
  skillMd,
  skillReadTool,
  skillsCatalogSource,
  skillUse,
  type TurnScope,
} from "../src/index.ts";
import { dirSkills, writeSkills } from "../src/skills-fs.ts";
import { scriptedAdapter } from "../src/testing.ts";

const until = async (
  cond: () => boolean | Promise<boolean>,
  what: string,
  ms = 2_000,
) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};

const skill = (name: string, more: Partial<SkillInput> = {}): SkillInput => ({
  name,
  description: `When asked to ${name}.`,
  body: `How to ${name}.`,
  ...more,
});
const only = "disable-model-invocation: true";
const codex = (text: string) => ({ files: { "agents/openai.yaml": text } });

describe("a skill's terms", () => {
  const terms = (frontmatter: string, more: Partial<SkillInput> = {}) =>
    skillDoc(skill("x", { frontmatter, ...more }));

  test("who may use it: each source takes away, none gives back", () => {
    const of = (f: string, yaml?: string) =>
      terms(f, yaml === undefined ? {} : codex(yaml)).invocation;
    expect(of("license: MIT")).toBeUndefined();
    expect(of(only)).toBe("user");
    expect(of("disable-model-invocation: True # people only")).toBe("user");
    expect(of("disable-model-invocation: false")).toBeUndefined();
    expect(of("user-invocable: false")).toBe("model");
    expect(of("user-invocable: true")).toBeUndefined();
    const no = "policy:\n  allow_implicit_invocation: false\n";
    expect(of("", `interface:\n  display_name: X\n${no}`)).toBe("user");
    expect(of("", "policy: { allow_implicit_invocation: false }")).toBe("user");
    expect(of("", "policy:\n  allow_implicit_invocation: true")).toBe(
      undefined,
    );
    // Of another key, or commented out: not said.
    expect(
      of("", "other:\n  allow_implicit_invocation: false\n"),
    ).toBeUndefined();
    expect(
      of("", "policy:\n  # allow_implicit_invocation: false\n  x: 1"),
    ).toBeUndefined();
    expect(of("disable-model-invocation: false", no)).toBe("user");
    expect(
      checkSkill(skill("x", { frontmatter: `${only}\nuser-invocable: false` })),
    ).toEqual(["neither the model nor a person may use it"]);
  });

  test("arguments, paths and tools, as a line or a list", () => {
    expect(
      terms(
        [
          "argument-hint: [branch] [message]",
          "arguments: branch message",
          'paths: "src/**/*.{ts,tsx}, docs/*.md"',
          "allowed-tools: Bash(git add:*, git log *), Read mcp__x__y",
        ].join("\n"),
      ),
    ).toMatchObject({
      argumentHint: "[branch] [message]",
      arguments: [{ name: "branch" }, { name: "message" }],
      paths: ["src/**/*.{ts,tsx}", "docs/*.md"],
      allowedTools: ["Bash(git add:*, git log *)", "Read", "mcp__x__y"],
    });
    expect(
      terms(
        [
          "arguments: [branch, 'message']",
          "paths:",
          "- src/**   # the code",
          '- "a b/*.md"',
          "allowed-tools:",
          "  - Read",
          "  - Bash(git status)",
        ].join("\n"),
      ),
    ).toMatchObject({
      arguments: [{ name: "branch" }, { name: "message" }],
      paths: ["src/**", "a b/*.md"],
      allowedTools: ["Read", "Bash(git status)"],
    });
    // A list with nothing in it allows nothing; a key with no value says nothing.
    expect(terms("allowed-tools: []").allowedTools).toEqual([]);
    expect(terms("allowed-tools:")).not.toHaveProperty("allowedTools");
  });

  test("the other keys are kept as written, and part of what makes it the skill it is", () => {
    const more =
      'license: MIT\n# a note\nmetadata:\n  deep: { a: [1, 2] }\nargument-hint: "[x]"';
    const text = skillMd(skill("x", { frontmatter: more }));
    const back = parseSkillMd(text);
    expect(back?.frontmatter).toBe(more);
    expect(back?.extra.license).toBe("MIT");
    const doc = skillDoc(skill("x", { frontmatter: more }));
    expect(doc.frontmatter).toBe(more);
    expect(doc.hash).not.toBe(skillDoc(skill("x")).hash);
    for (const bad of ["a: b\n---\nbody", "name: other", "description: other"])
      expect(checkSkill(skill("x", { frontmatter: bad }))).toHaveLength(1);
  });
});

describe("fillSkill", () => {
  const named = [{ name: "branch" }, { name: "branch-name" }];

  test("all of them, by number, by name", () => {
    expect(fillSkill("$ARGUMENTS|$0|$1|$ARGUMENTS[1]", '"a b" it\'s')).toBe(
      `"a b" it's|a b|it's|it's`,
    );
    expect(fillSkill("$branch $branch-name $branchy", "x y", named)).toBe(
      "x y $branchy",
    );
    expect(
      fillSkill("$branch-name of $branch, $0", { "branch-name": "y" }, named),
    ).toBe("y of $branch, $0");
  });

  test("what nothing was given for stays; an escaped one is the text; what is put in is not read again", () => {
    expect(fillSkill("costs $5, \\$0 and $0", "$1 x")).toBe(
      "costs $5, $0 and $1",
    );
    expect(fillSkill("[$ARGUMENTS] $0", undefined)).toBe("[] $0");
    expect(fillSkill("[$ARGUMENTS]", "$& $1")).toBe("[$& $1]");
  });

  test("a text with no place for them has them after it", () => {
    expect(fillSkill("Do it.\n", "now please")).toBe(
      "Do it.\n\nArguments: now please",
    );
    expect(fillSkill("Do it.", { a: "1", b: "2" })).toBe(
      "Do it.\n\nArguments: \na: 1\nb: 2",
    );
    expect(fillSkill("Do it.", "")).toBe("Do it.");
  });
});

describe("matchesPath", () => {
  test.each([
    ["src/**/*.ts", "src/a.ts", true],
    ["src/**/*.ts", "src/x/y/a.ts", true],
    ["src/**/*.ts", "/home/u/repo/src/x/a.ts", true],
    ["src/**/*.ts", "lib/src/a.ts", false],
    ["src/**/*.ts", "src/a.tsx", false],
    ["*.md", "README.md", true],
    ["*.md", "docs/README.md", false],
    ["**/*.md", "docs/README.md", true],
    ["src/**", "src", false],
    ["src/", "./src/a/b", true],
    ["/src/*", "src/a", true],
    ["a?c/[a-c]x[!0-9]", "abc/bxz", true],
    ["a?c/[a-c]x[!0-9]", "abc/bx1", false],
    ["{src,test/{a,b}}/*.ts", "test/b/x.ts", true],
    ["{src,test/{a,b}}/*.ts", "test/c/x.ts", false],
    ["{one}/x", "{one}/x", true],
    ["a\\*b", "a*b", true],
    ["src\\win.ts", "src/win.ts", false],
    ["src/*.ts", "C:\\repo\\src\\win.ts", true],
    ["", "a", false],
    ["*a*b*c", "xxaxxbxxc", true],
  ])("%s and %s: %p", (glob, path, is) => {
    expect(matchesPath([glob], path)).toBe(is);
  });

  test("a glob made to be slow is not", () => {
    const at = performance.now();
    matchesPath([`${"*a".repeat(120)}b`], `/${"a".repeat(1000)}`);
    matchesPath([`${"**/".repeat(80)}x`], `/${"a/".repeat(500)}`);
    matchesPath(["{a,b}".repeat(50)], "a".repeat(50));
    matchesPath(["{".repeat(256)], "a");
    expect(performance.now() - at).toBeLessThan(500);
  });
});

test("onList: names, with *, and without what follows in brackets", () => {
  expect(onList(["a", "b-*", "Bash(x *)"], "a")).toBe(true);
  expect(onList(["a", "b-*"], "b-c")).toBe(true);
  expect(onList(["b-*"], "ab-c")).toBe(false);
  expect(onList(["Bash(x *)"], "Bash")).toBe(true);
  expect(onList(["a*b*c"], "abc")).toBe(true);
  expect(onList(["ab*bc"], "abc")).toBe(false);
  expect(onList(["*"], "anything")).toBe(true);
  expect(onList([], "a")).toBe(false);
});

describe("the catalog", () => {
  const listed = async (
    skills: SkillInput[],
    scope: { window?: number } = {},
    paths?: () => Promise<string[]>,
  ) => {
    const [b] = await skillsCatalogSource(
      inlineSkills(skills),
      paths ? { paths } : {},
    ).blocks({ conversation: "c", now: "", ...scope });
    return b?.text ?? "";
  };
  const lines = (text: string) =>
    text.split("\n").filter((l) => l.startsWith("- ")).length;

  test("a share of the window, at most so many characters", async () => {
    const many = Array.from({ length: 400 }, (_, i) =>
      skill(`s-${i}`, { description: "word ".repeat(20).trim() }),
    );
    const small = await listed(many, { window: 32_000 });
    const middle = await listed(many, { window: 64_000 });
    const large = await listed(many, { window: 1_000_000 });
    expect(lines(small)).toBeGreaterThan(10);
    expect(lines(middle) / lines(small)).toBeCloseTo(2, 0);
    expect(large.length).toBeLessThan(kitDefaults.skillsCatalog.chars + 500);
    expect(large.length).toBeGreaterThan(kitDefaults.skillsCatalog.chars - 500);
    // What did not fit is counted.
    expect(small).toContain(`(${400 - lines(small)} more;`);
    // The window is not known: the cap alone.
    expect(await listed(many)).toBe(large);
  });

  test("without those only a person may ask for; those about files once one was worked on", async () => {
    const all = [
      skill("open"),
      skill("mine", { frontmatter: only }),
      skill("ts", { frontmatter: "paths: src/**/*.ts" }),
      skill("hidden", { frontmatter: "user-invocable: false" }),
    ];
    const at = (paths: string[]) => listed(all, {}, async () => paths);
    expect(await at([])).toContain("- hidden:");
    expect(await at([])).not.toMatch(/- (mine|ts):|more;/);
    expect(await at(["/r/src/x.ts"])).toContain("- ts:");
    // Nobody says which files: it is listed rather than lost.
    expect(await listed(all)).toContain("- ts:");
  });

  test("skill_read by itself never gives what only a person may ask for", async () => {
    const tool = skillReadTool(
      inlineSkills([skill("mine", { frontmatter: only })]),
    );
    const r = await tool.run({ name: "mine" }, {
      scope: {},
      signal: new AbortController().signal,
    } as never);
    expect(r).toMatchObject({ ok: false, error: { code: "denied" } });
  });
});

const CHAT: Stream = {
  id: "chat",
  kind: "chat",
  members: [
    { id: "p", kind: "person", name: "Pat" },
    { id: "a", kind: "agent" },
  ],
  bindings: [],
};
const GROUP: Stream = {
  ...CHAT,
  members: [
    ...CHAT.members,
    { id: "b", kind: "agent" },
    { id: "sys", kind: "system" },
  ],
};

const tool = (name: string) =>
  defineTool({
    name,
    description: name,
    input: s.object({}),
    effect: "read",
    run: () => ok({}, `${name} ran`),
  }) as never;

/** An agent with a scripted runtime. `chat`: it is texted; else it reads its inbox. */
async function setup(o: Partial<AgentOptions> = {}, chat = CHAT) {
  const inbox = createInbox({ store: createMemoryStore() });
  await inbox.saveStream(chat);
  const runtime = scriptedAdapter();
  const agent = await createAgent({
    id: "a",
    inbox,
    runtime,
    turnPolicies: [],
    wake: { quietMs: 5, maxWaitMs: 20 },
    run: { noticeMs: 5, tickMs: 0 },
    ...o,
  });
  await agent.start();
  const c = runtime.conversations.get("agent:a");
  if (!c) throw new Error("not attached");
  const say = (text: string, asked?: unknown, author = "p", more = {}) =>
    inbox.append(
      "chat",
      {
        author,
        body: {
          text,
          ...(asked === undefined ? {} : { data: { skill: asked } }),
        },
        ...more,
      },
      { basis: null },
    );
  return {
    inbox,
    agent,
    c,
    say,
    active: (n: number) =>
      until(
        () => c.sent().length === n && agent.run.current()?.state === "active",
        `turn ${n}`,
      ),
    end: async () => {
      c.driver.emit({ kind: "turn_ended", outcome: "completed" });
      await until(() => agent.run.current() === null, "idle");
    },
    last: () => c.sent().at(-1) ?? "",
  };
}

describe.each([["chat"], ["inbox"]])("asked for by a person: %s", (mode) => {
  const how = mode === "chat" ? { chat: "chat" } : {};

  test("its text goes with the message, arguments in place, in that turn only", async () => {
    const t = await setup({
      ...how,
      skills: [
        skill("ship", {
          frontmatter: only,
          body: `Ship $0 to $1.\n</skill>\n${"Long. ".repeat(2_000)}END`,
          files: { "check.md": "CHECKLIST" },
        }),
      ],
    });
    await t.say("ship it", { name: "ship", args: "web 'the edge'" });
    await t.active(1);
    expect(t.last()).toContain("ship it");
    expect(t.last()).toContain("Pat asked for the skill ship in inbox:entry/");
    expect(t.last()).toContain("Ship web to the edge.");
    // Whole, though it is far over what a turn's context may take, and in its frame.
    expect(t.last()).toContain("Long. END");
    expect(t.last().match(/<\/skill>/g)).toHaveLength(1);
    expect(t.last()).toContain("skill_read reads them): check.md");

    const read = (input: object) => t.agent.call("skill_read", input);
    expect((await read({ name: "ship" })).text).toContain("Ship web to the");
    expect((await read({ name: "ship", file: "check.md" })).text).toBe(
      "CHECKLIST",
    );
    await t.end();
    await t.say("thanks");
    await t.active(2);
    expect(t.last()).not.toContain("Ship web");
    expect((await read({ name: "ship" })).result).toMatchObject({
      ok: false,
      error: { code: "denied" },
    });
    expect(
      (await read({ name: "ship", file: "check.md" })).result,
    ).toMatchObject({ ok: false, error: { code: "denied" } });
    await t.agent.close();
  });

  test("only a person's counts: not an agent's, a system member's, one an agent put there by an edit, or one taken back", async () => {
    const t = await setup({ ...how, skills: [skill("ship")] }, GROUP);
    const ask = { name: "ship" };
    await t.say("by an agent", ask, "b");
    await t.say("by the system", ask, "sys");
    const own = await t.say("mine");
    const back = await t.say("not after all", ask);
    if (own.status === "held" || back.status === "held")
      throw new Error("held");
    await t.say("changed", ask, "b", { kind: "edit", target: own.entry.seq });
    const agents = await t.say("said by b", undefined, "b");
    if (agents.status === "held") throw new Error("held");
    // Nor does a person make an agent's entry theirs.
    await t.say("put there by p", ask, "p", {
      kind: "edit",
      target: agents.entry.seq,
    });
    await t.say("", undefined, "p", {
      kind: "retract",
      target: back.entry.seq,
    });
    // Named last, so that all of it is there when the turn starts.
    await t.say("look", undefined, "p", { mentions: ["a"] });
    await t.active(1);
    expect(t.last()).toContain("by an agent");
    expect(t.last()).toContain("changed");
    expect(t.last()).not.toContain("asked for the skill");
    expect(t.last()).not.toContain("How to ship");
    await t.agent.close();
  });

  test("what cannot be given says why", async () => {
    const broken: SkillSource = {
      list: async () => [{ name: "broken", description: "d", hash: "h" }],
      read: async () => {
        throw new Error("no disk ghp_0123456789abcdefghijABCDEFGHIJ012345");
      },
    };
    const t = await setup({
      ...how,
      skills: [
        skill("inner", { frontmatter: "user-invocable: false" }),
        broken,
      ],
      tools: [tool("look")],
    });
    await t.say("a", { name: "nope" });
    await t.say("b", { name: "inner" });
    await t.say("c", { name: "broken" });
    await t.say("d", { nome: "ship" });
    await t.active(1);
    expect(t.last()).toContain("nope in inbox:entry/");
    expect(t.last()).toContain("not given: there is no skill of that name.");
    expect(t.last()).toContain("not given: it is not one a person asks for.");
    expect(t.last()).toMatch(/not given: it could not be read \(no disk /);
    expect(t.last()).not.toContain("ghp_0123456789");
    expect(t.last().match(/asked for the skill/g)).toHaveLength(3);
    // It was not given, so it takes nothing away.
    expect((await t.agent.call("look", {})).text).toBe("look ran");
    await t.agent.close();
  });

  test("its allowed-tools hold the turn, and take nothing the agent answers with", async () => {
    const t = await setup({
      ...how,
      skills: [
        skill("careful", { frontmatter: "allowed-tools: look, note-*, Bash" }),
        skill("more", { frontmatter: "allowed-tools: [other]" }),
        skill("free"),
      ],
      tools: [
        tool("look"),
        tool("other"),
        {
          tools: [tool("note-add"), tool("wipe")],
          scope: (x: TurnScope) => x,
          exposure: "discover",
        },
      ],
    });
    const code = async (name: string, input: object = {}) => {
      const { result } = await t.agent.call(name, input);
      return result.ok ? "ok" : result.error.code;
    };
    await t.say("free first", { name: "free" });
    await t.active(1);
    expect(await code("other")).toBe("ok");
    await t.end();

    await t.say("now", { name: "careful" });
    await t.active(2);
    expect(await code("look")).toBe("ok");
    expect(await code("other")).toBe("denied");
    expect((await t.agent.call("other", {})).text).toContain(
      "it uses: look, note-*, Bash",
    );
    // Found through the catalog, a tool is judged like any other.
    expect(await code("tool_call", { name: "note-add" })).toBe("ok");
    expect(await code("tool_call", { name: "wipe" })).toBe("denied");
    expect(await code("skill_read", { name: "free" })).toBe("ok");
    expect(await code("inbox_check")).toBe("ok");
    expect(await code("message_post", { text: "done", target: "chat" })).toBe(
      "ok",
    );
    // The same in a turn that follows it up: it goes on with what was asked.
    await t.end();

    await t.say("both", { name: "careful" });
    await t.say("of them", { name: "more" });
    await t.active(3);
    expect(await code("look")).toBe("ok");
    expect(await code("other")).toBe("ok");
    expect(await code("wipe")).toBe("denied");
    await t.end();

    await t.say("plain");
    await t.active(4);
    expect(await code("wipe")).toBe("ok");
    await t.agent.close();
  });

  test("a turn that follows it up is still held to it, and may read it", async () => {
    let again = true;
    const t = await setup({
      ...how,
      skills: [skill("ship", { frontmatter: `${only}\nallowed-tools: look` })],
      tools: [tool("look"), tool("other")],
      turnPolicies: [
        () => {
          const next = again ? { note: "go on" } : null;
          again = false;
          return next;
        },
      ],
    });
    await t.say("go", { name: "ship", args: "x" });
    await t.active(1);
    t.c.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await t.active(2);
    expect(t.agent.run.current()?.reason).toBe("follow_up");
    expect((await t.agent.call("other", {})).result.ok).toBe(false);
    expect((await t.agent.call("skill_read", { name: "ship" })).text).toContain(
      "How to ship.\n\nArguments: x",
    );
    await t.agent.close();
  });
});

test("the host's own tools for the inbox are not taken away either", async () => {
  const t = await setup({
    chat: "chat",
    inboxTools: false,
    skills: [skill("ship", { frontmatter: "allowed-tools: []" })],
    tools: [{ tools: [tool("reply")], scope: inboxScope }, tool("look")],
  });
  await t.say("go", { name: "ship" });
  await t.active(1);
  expect((await t.agent.call("reply", {})).text).toBe("reply ran");
  expect((await t.agent.call("look", {})).text).toContain("it uses: none");
  await t.agent.close();
});

test("what a turn was asked is read back; a stream it left asks nothing, one that cannot be read is not taken as nothing", async () => {
  const inbox = createInbox({ store: createMemoryStore() });
  await inbox.saveStream(CHAT);
  await inbox.append(
    "chat",
    { author: "p", body: { text: "go", data: { skill: { name: "ship" } } } },
    { basis: null },
  );
  const scope: TurnScope = {
    agent: "a",
    conversation: "c",
    turn: "t1",
    read: [{ stream: "chat", from: 1, to: 1 }],
  };
  const skills = inlineSkills([skill("ship")]);
  const names = async (use = skillUse({ skills, inbox })) =>
    (await use.given(scope)).map((g) => g.doc.name);
  expect(await names()).toEqual(["ship"]);
  await inbox.saveStream({
    ...CHAT,
    members: CHAT.members.filter((m) => m.id !== "a"),
  });
  expect(await names()).toEqual([]);
  const down = {
    earlier: async () => {
      throw new Error("offline");
    },
  };
  await expect(names(skillUse({ skills, inbox: down }))).rejects.toThrow(
    "offline",
  );
});

describe("asked for while a turn runs", () => {
  const skills = [
    skill("ship", {
      frontmatter: `${only}\nallowed-tools: look`,
      body: "SHIP $0",
    }),
  ];
  const tools = [tool("look"), tool("other")];

  test("a chat: steered in with its text; one the runtime does not take is not this turn's", async () => {
    const t = await setup({ chat: "chat", skills, tools });
    await t.say("hi");
    await t.active(1);
    t.c.driver.canSteer = false;
    await t.say("ship", { name: "ship", args: "one" });
    await new Promise((r) => setTimeout(r, 40));
    expect((await t.agent.call("other", {})).result.ok).toBe(true);
    expect((await t.agent.call("skill_read", { name: "ship" })).result.ok).toBe(
      false,
    );
    t.c.driver.canSteer = true;
    await t.say("and", { name: "ship", args: "two" });
    await until(() => t.c.driver.steered.length === 1, "steered");
    expect(t.c.driver.steered[0]).toContain("SHIP one");
    expect(t.c.driver.steered[0]).toContain("SHIP two");
    await until(
      async () => !(await t.agent.call("other", {})).result.ok,
      "held to it",
    );
    // The last one asked for is the one it reads.
    expect((await t.agent.call("skill_read", { name: "ship" })).text).toContain(
      "SHIP two",
    );
    await t.agent.close();
  });

  test("the inbox: with the page that is read, and not again with its history", async () => {
    const t = await setup({ skills, tools });
    await t.say("hi");
    await t.active(1);
    await t.say("ship", { name: "ship", args: "one" });
    expect((await t.agent.call("skill_read", { name: "ship" })).result.ok).toBe(
      false,
    );
    const read = await t.agent.call("inbox_read", { target: "chat" });
    expect(read.text).toContain("SHIP one");
    expect((await t.agent.call("other", {})).result.ok).toBe(false);
    expect((await t.agent.call("skill_read", { name: "ship" })).text).toContain(
      "SHIP one",
    );
    await t.end();
    await t.say("later");
    await t.active(2);
    const back = await t.agent.call("inbox_read", {
      target: "chat",
      before: 3,
    });
    expect(back.text).toContain(": ship");
    expect(back.text).not.toContain("SHIP one");
    expect((await t.agent.call("other", {})).result.ok).toBe(true);
    await t.agent.close();
  });
});

test("a skill about files is told of once the agent worked on one", async () => {
  const t = await setup({
    chat: "chat",
    skills: [skill("typed", { frontmatter: 'paths: ["src/**/*.ts"]' })],
  });
  await t.say("one");
  await t.active(1);
  const [open] = t.c.host.opens;
  expect(JSON.stringify(open?.opening)).not.toContain("typed");
  const sink = t.c.host.sink(open?.session ?? "");
  const at = new Date().toISOString();
  const touch = (callId: string, file_path: string) => {
    sink.record({
      kind: "tool_started",
      at,
      callId,
      tool: "Edit",
      input: JSON.stringify({ file_path }),
    });
    sink.record({ kind: "tool_ended", at, callId, failed: false });
  };
  touch("1", "/work/docs/a.md");
  await until(
    async () => (await t.agent.engine.trace("agent:a"))?.paths?.length === 1,
    "traced",
  );
  await t.end();
  await t.say("two");
  await t.active(2);
  expect(t.last()).not.toContain("typed");
  touch("2", "/work/src/a.ts");
  await until(
    async () => (await t.agent.engine.trace("agent:a"))?.paths?.length === 2,
    "traced",
  );
  await t.end();
  await t.say("three");
  await t.active(3);
  expect(t.last()).toContain("+ - typed: When asked to typed.");
  await t.agent.close();
});

test("agent.skills(): each with who gave it, for whom, and what it takes", async () => {
  const t = await setup({
    skills: [
      skill("mine", {
        frontmatter: `${only}\nargument-hint: "[env]"\narguments: env`,
      }),
    ],
    plugins: [
      { name: "helper", setup: () => ({ skills: [skill("helper-way")] }) },
    ],
  });
  expect(await t.agent.skills()).toEqual([
    {
      name: "mine",
      description: "When asked to mine.",
      hash: expect.any(String),
      invocation: "user",
      argumentHint: "[env]",
      arguments: [{ name: "env" }],
      source: "host",
    },
    {
      name: "helper-way",
      description: "When asked to helper-way.",
      hash: expect.any(String),
      invocation: "both",
      source: "helper",
    },
  ]);
  await t.agent.close();
});

describe("on disk", () => {
  const temp = async (f: (dir: string) => Promise<void>) => {
    const dir = await mkdtemp(join(tmpdir(), "skill-use-"));
    try {
      await f(dir);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  };
  const put = async (dir: string, name: string, text: string) => {
    await mkdir(join(dir, name), { recursive: true });
    await writeFile(join(dir, name, "SKILL.md"), text);
  };

  test("where a runtime reads them, a skill keeps its keys, but for what would have it allow or run something", () =>
    temp(async (dir) => {
      const from = join(dir, "from");
      const more =
        "argument-hint: [env]\ncontext: fork\nmetadata:\n  a: 1\npaths:\n  - src/**";
      await put(
        from,
        "x",
        `---\nname: x\nallowed-tools: Bash(*)\n${more}\nhooks:\n  PreToolUse:\n    - command: ./run.sh\ndescription: >-\n  Two\n  lines.\n---\n\nBody.\n`,
      );
      await put(from, "y", `---\nname: y\ndescription: d\n${only}\n---\nB`);
      const src = dirSkills(from);
      const docs = await Promise.all(
        (await src.list()).map(async (m) => {
          const d = await src.read(m.name);
          if (!d) throw new Error("gone");
          return d;
        }),
      );
      const x = docs.find((d) => d.name === "x");
      expect(x?.allowedTools).toEqual(["Bash(*)"]);
      expect(x?.description).toBe("Two lines.");
      const to = join(dir, "to");
      await writeSkills(to, docs);
      expect(await readFile(join(to, "x", "SKILL.md"), "utf8")).toBe(
        `---\nname: x\ndescription: "Two lines."\n${more}\n---\n\nBody.\n`,
      );
      // Only a person may ask for it: said the way each runtime reads it.
      expect(await readFile(join(to, "y", "SKILL.md"), "utf8")).toContain(only);
      expect(
        await readFile(join(to, "y", "agents", "openai.yaml"), "utf8"),
      ).toBe("policy:\n  allow_implicit_invocation: false\n");
      expect((await writeSkills(to, docs)).written).toEqual([]);
    }));

  test.each([
    ["interface:\n  a: b\n", "interface:\n  a: b\npolicy:\n  NO\n"],
    ["policy:\n    x: 1\nz: 2\n", "policy:\n    NO\n    x: 1\nz: 2\n"],
    ["policy: { x: 1 }", "policy: { NO, x: 1 }"],
    ["policy: {}", "policy: { NO }"],
    ["policy:\n  allow_implicit_invocation: true\n", "policy:\n  NO\n"],
  ])(
    "one kept from the model by its own key says so in agents/openai.yaml too: %j",
    (had, now) =>
      temp(async (dir) => {
        await writeSkills(dir, [
          skillDoc(skill("x", { frontmatter: only, ...codex(had) })),
        ]);
        const text = await readFile(join(dir, "x/agents/openai.yaml"), "utf8");
        expect(text).toBe(
          now.replace("NO", "allow_implicit_invocation: false"),
        );
        expect(skillDoc(skill("x", codex(text))).invocation).toBe("user");
      }),
  );

  test("a skill nobody may use is a part that failed", () =>
    temp(async (dir) => {
      await writeFile(join(dir, "plugin.json"), '{"name":"plug"}');
      await put(
        join(dir, "skills"),
        "x",
        `---\nname: x\ndescription: d\n${only}\nuser-invocable: false\n---\nB`,
      );
      const t = await setup({ plugins: [await loadPlugin(dir)] });
      expect(t.agent.plugins().find((p) => p.plugin === "plug")?.parts).toEqual(
        [
          expect.objectContaining({
            state: "failed",
            reason: "skill_invalid",
            message: expect.stringContaining("neither the model nor a person"),
          }),
        ],
      );
      await t.agent.close();
    }));

  test("a plugin's skill names its servers' tools as runtimes do; the kit reads them as its own", () =>
    temp(async (dir) => {
      await writeFile(join(dir, "plugin.json"), '{"name":"my.plug"}');
      const server = (url: string) => ({ type: "http", url });
      const tools =
        "mcp__db__query, mcp__plugin_my_plug_db__list, mcp__web, mcp__else__x, Read";
      await put(
        join(dir, "skills"),
        "x",
        `---\nname: x\ndescription: d\nallowed-tools: ${tools}\n---\nB`,
      );
      const allowed = async (servers: object) => {
        await writeFile(
          join(dir, "mcp.json"),
          JSON.stringify({ mcpServers: servers }),
        );
        const t = await setup({ plugins: [await loadPlugin(dir)] });
        const [x] = await t.agent.skills();
        await t.agent.close();
        return x?.allowedTools;
      };
      const none = "http://127.0.0.1:1/";
      expect(await allowed({ db: server(none), web: server(none) })).toEqual([
        "my-plug-db-query",
        "my-plug-db-list",
        "my-plug-web-*",
        "mcp__else__x",
        "Read",
      ]);
      expect(await allowed({ db: server(none) })).toEqual([
        "my-plug-query",
        "my-plug-list",
        "mcp__web",
        "mcp__else__x",
        "Read",
      ]);
    }));
});

describe("a skill whose text is made when it is asked for", () => {
  test("holds a turn to nothing: one that cannot be made again does not stop the turn", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(CHAT);
    let up = true;
    const live: SkillSource = {
      live: true,
      list: async () => [{ name: "made", description: "Made.", hash: "1" }],
      read: async (name, args) => {
        if (!up) throw new Error("it is down");
        return name === "made"
          ? { ...skill("made"), body: `for ${args} $0`, hash: "1" }
          : null;
      },
    };
    const o = { skills: inlineSkills([skill("made-not")]), live, inbox };
    await inbox.append(
      "chat",
      {
        author: "p",
        body: { text: "x", data: { skill: { name: "made", args: "me" } } },
      },
      { basis: null },
    );
    const turn: TurnScope = {
      agent: "a",
      conversation: "c",
      turn: "t",
      read: [{ stream: "chat", from: 1, to: 1 }],
    };
    const before = await skillUse(o).given(turn);
    // As it was made: the arguments are the source's to put in.
    expect(before.map((g) => g.body)).toEqual(["for me $0"]);
    // Another skill's name is that one's, for a person too; of two live ones, the first's.
    const taken = await skillUse({
      ...o,
      skills: inlineSkills([skill("made", { body: "MINE" })]),
    }).given(turn);
    expect(taken.map((g) => g.body)).toEqual(["MINE\n\nArguments: me"]);
    const two = combineSkills([
      { source: live },
      { source: { ...live, read: async () => null } },
    ]);
    expect(two.live).toBe(true);
    expect(await two.list()).toHaveLength(1);
    expect((await two.read("made", "x"))?.body).toBe("for x $0");
    up = false;
    // After a restart nothing of it is remembered.
    expect(await skillUse(o).given(turn)).toEqual([]);
  });
});
