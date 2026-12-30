import { afterEach, describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { extractRefs, parseRef } from "@rien7/agent-context/core";
import { resolverContract } from "@rien7/agent-context/testkit";
import { loadPlugin } from "../src/external.ts";
import {
  type Agent,
  inlineSkills,
  memoryKv,
  memoryTrust,
  pluginTerms,
} from "../src/index.ts";
import { promptArgs } from "../src/mcp-prompts.ts";
import {
  readResourceId,
  resourceKind,
  resourceRef,
  templateRef,
} from "../src/mcp-refs.ts";
import { resourceResolver } from "../src/mcp-resources.ts";
import { scriptedAdapter } from "../src/testing.ts";
import { agentWith, closeAll, closing, server, until } from "./with-servers.ts";

afterEach(closeAll);

const DOC = "file:///docs/a.md";
const REF = "mcp:m/fx/file_3A_2F_2F/docs/a.md";
const SHELF = {
  resources: [
    {
      uri: DOC,
      name: "a",
      title: "Doc A",
      description: "The first.",
      mimeType: "text/markdown",
      text: "line one\nline two",
    },
    { uri: "img://b", name: "b", mimeType: "image/png", blob: "AAAABBBB" },
  ],
  templates: [{ uriTemplate: "made:{what}/{part}", name: "made" }],
};
const card = async (agent: Agent, ref: string, cursor?: string) => {
  const { result } = await agent.call("context_resolve", {
    ref,
    ...(cursor ? { cursor } : {}),
  });
  return result.ok
    ? (result.value as {
        ref: string;
        title?: string;
        text: string;
        more?: string;
        attrs?: Record<string, string>;
        refs?: string[];
      })
    : { failed: result.error };
};
const part = (agent: Agent, server = "fx") =>
  agent.plugins()[0]?.parts.find((p) => p.id === `server:${server}`);

describe("a resource's reference", () => {
  test("is one the grammar takes, and says the URI exactly", () => {
    const kind = resourceKind("m");
    for (const uri of [
      DOC,
      "https://example.com/a?b=c&d=%20#e",
      "x:",
      "x:/",
      "x://a//b/",
      "x:.a/..b./.c",
      "x:a_b_2F",
      "x:日本/é🙂",
      "a",
      "/",
      ".",
    ]) {
      const text = resourceRef(kind, "s", uri);
      const ref = parseRef(text, {});
      expect(ref).toMatchObject({ form: "full", kind: "mcp:m" });
      expect(readResourceId(ref?.form === "full" ? ref.id : "")).toEqual({
        server: "s",
        uri,
      });
      expect(extractRefs(`[x](${text})`, {})).toHaveLength(1);
    }
    expect(resourceRef(kind, "fx", DOC)).toBe(REF);
    const odd = resourceRef(kind, "a/b c");
    expect(parseRef(odd, {})).not.toBeNull();
    expect(readResourceId(odd.slice("mcp:m/".length))).toEqual({
      server: "a/b c",
    });
    for (const bad of ["s/_", "s/_G0", "s/_FF", "_2"])
      expect(readResourceId(bad)).toBeNull();
    // Written by hand, a name in another script may be left as it is.
    const plain = parseRef("mcp:m/s/x_3A日本/é🙂", {});
    expect(readResourceId(plain?.form === "full" ? plain.id : "")).toEqual({
      server: "s",
      uri: "x:日本/é🙂",
    });
  });

  test("each plugin has a kind of its own", () => {
    const names = ["a-b", "a_b", "a.b", "A-b", "1a", "日本", "日 本", "ab"];
    const kinds = names.map(resourceKind);
    expect(new Set(kinds).size).toBe(names.length);
    for (const k of kinds) expect(parseRef(`${k}/x`, {})?.kind).toBe(k);
    expect(resourceKind("a-b")).toBe("mcp:a_b");
  });

  test("a template is one to fill in", () => {
    const of = (t: string) => templateRef("mcp:m", "s", t);
    expect(of("made:{what}/{+part}.md")).toBe(
      "mcp:m/s/made_3A{what}/{part}.md",
    );
    expect(of("db://{table}")).toBe("mcp:m/s/db_3A_2F/{table}");
    // More than names: not one the kit can say.
    expect(of("x{?q}")).toBeNull();
    expect(of("x{a,b}")).toBeNull();
  });
});

describe("the resolver", () => {
  const kind = "mcp:m";
  const texts: Record<string, string> = {
    "x:1": "one line\nand another, longer line\n\nand a third",
    "x:2": "short",
  };
  const make = () => {
    const reads: string[] = [];
    const resolver = resourceResolver({
      kind,
      servers: () => [
        {
          name: "s",
          resources: [{ uri: "x:1", name: "one" }],
          templates: [],
          read: async (uri) => {
            reads.push(uri);
            const text = texts[uri];
            return text === undefined ? null : [{ uri, text }];
          },
        },
      ],
    });
    return { resolver, reads };
  };
  resolverContract(test, () => ({
    resolver: make().resolver,
    known: [
      resourceRef(kind, "s"),
      resourceRef(kind, "s", "x:1"),
      resourceRef(kind, "s", "x:2"),
    ],
  }));

  test("the pages of one reading are of one text; the next reading is new", async () => {
    const { resolver, reads } = make();
    const ref = parseRef(resourceRef(kind, "s", "x:1"), {});
    if (ref?.form !== "full") throw new Error("no ref");
    const at = (cursor?: string) =>
      resolver.resolve(ref, {
        scope: { conversation: "c" },
        budget: 8,
        ...(cursor ? { cursor } : {}),
      });
    let page = await at();
    while (page?.more) page = await at(page.more);
    expect(reads).toEqual(["x:1"]);
    await at();
    await at();
    expect(reads).toEqual(["x:1", "x:1", "x:1"]);
  });
});

describe("a server's resources", () => {
  test("are read by reference: text as text, the rest as one line", async () => {
    const s = server("fx", SHELF);
    const { agent, runtime } = await agentWith([s.spec]);
    expect(part(agent)).toMatchObject({ state: "ready", resources: 3 });
    // The agent is told where the list is.
    const c = runtime.conversations.get("agent:a");
    expect(JSON.stringify(c?.host.opens)).toContain("the reference mcp:m/fx ");

    const list = await card(agent, "mcp:m/fx");
    expect(list).toMatchObject({
      title: "resources of fx",
      refs: [REF, "mcp:m/fx/img_3A_2F/b"],
    });
    expect("text" in list && list.text.split("\n")).toEqual([
      `- [Doc A](${REF}) (text/markdown): The first.`,
      "- [b](mcp:m/fx/img_3A_2F/b) (image/png)",
      expect.stringContaining("By a pattern"),
      "- made: mcp:m/fx/made_3A{what}/{part}",
    ]);

    expect(await card(agent, REF)).toMatchObject({
      ref: REF,
      title: "Doc A",
      text: "line one\nline two",
      attrs: { server: "fx", uri: DOC, mimeType: "text/markdown" },
    });
    expect(await card(agent, "mcp:m/fx/img_3A_2F/b")).toMatchObject({
      text: "[binary image/png, 8 base64 chars] img://b",
    });
    // Not in the list: by a pattern.
    expect(await card(agent, "mcp:m/fx/made_3Ax/y")).toMatchObject({
      text: "made of x/y",
    });
    for (const none of ["mcp:m/fx/nope", "mcp:m/other/x", "mcp:m/other"])
      expect(await card(agent, none)).toMatchObject({
        failed: { code: "not_found" },
      });
    // A tool that points at one gives its reference.
    expect((await agent.call("fx-links", {})).text).toBe(
      `[resource a text/markdown] ${DOC} (${REF})`,
    );
    // Messages have a tool of their own.
    expect((await agent.call("context_read", { ref: REF })).text).toContain(
      "context_resolve",
    );
  });

  test("a long one comes in pages, within the budget of any other record", async () => {
    const text = Array.from({ length: 3_000 }, (_, i) => `line ${i}`).join(
      "\n",
    );
    const s = server("fx", { resources: [{ uri: DOC, name: "a", text }] });
    const { agent } = await agentWith([s.spec]);
    const pages: string[] = [];
    for (let more: string | undefined, n = 0; n < 50; n++) {
      const c = await card(agent, REF, more);
      if (!("text" in c)) throw new Error("not read");
      pages.push(c.text);
      more = c.more;
      if (!more) break;
    }
    expect(pages.length).toBeGreaterThan(1);
    expect(pages.join("\n")).toBe(text);
    expect(s.reads()).toEqual([`read ${DOC}`]);
  });

  test("are kept with its tools, and follow what the server says it has", async () => {
    const s = server("fx", SHELF);
    const cache = memoryKv();
    const first = await agentWith([s.spec], { cache });
    await first.agent.close();
    const { agent } = await agentWith([s.spec], { cache });
    // Known, and not connected to.
    expect(part(agent)).toMatchObject({ state: "idle", resources: 3 });
    expect(await card(agent, "mcp:m/fx")).toMatchObject({
      refs: { length: 2 },
    });
    expect(part(agent)?.state).toBe("idle");
    expect(await card(agent, REF)).toMatchObject({ title: "Doc A" });
    expect(part(agent)?.state).toBe("ready");

    await agent.call("fx-reshelve", {
      shelf: { resources: [{ uri: "x:new", name: "new", text: "n" }] },
    });
    await until(() => part(agent)?.resources === 1, "the new list");
    expect(await card(agent, "mcp:m/fx")).toMatchObject({
      text: "- [new](mcp:m/fx/x_3Anew)",
    });
    expect(await card(agent, REF)).toMatchObject({
      failed: { code: "not_found" },
    });
  });

  test("a list kept by an earlier version is read again", async () => {
    const s = server("fx", SHELF);
    const cache = memoryKv();
    const first = await agentWith([s.spec], { cache });
    await first.agent.close();
    const [row] = await cache.list("");
    if (!row) throw new Error("nothing kept");
    const { tools } = row.value as { tools: unknown[] };
    await cache.put(row.key, { v: 1, tools });
    const { agent } = await agentWith([s.spec], { cache });
    expect(part(agent)).toMatchObject({ state: "ready", resources: 3 });
  });

  test("not where the policy says no, or asks before every call", async () => {
    expect(pluginTerms([{}, {}]).server("fx").resources).toBe(true);
    await Promise.all(
      [{ resources: false as const }, { ask: "always" as const }].map(
        async (allServers) => {
          const s = server("fx", SHELF);
          const { agent } = await agentWith([s.spec], {
            policy: [{}, { allServers }],
          });
          expect(part(agent)).not.toHaveProperty("resources");
          for (const ref of ["mcp:m/fx", REF])
            expect(await card(agent, ref)).toMatchObject({
              failed: { code: "invalid_input" },
            });
          expect(s.reads()).toEqual([]);
        },
      ),
    );
  });

  test("a server that may not be read beside one that may", async () => {
    const [yes, no] = [server("yes", SHELF), server("no", SHELF)];
    const { agent } = await agentWith([yes.spec, no.spec], {
      policy: { servers: { no: { resources: false } } },
    });
    expect(await card(agent, "mcp:m/yes")).toHaveProperty("text");
    const ref = REF.replace("/fx/", "/no/");
    for (const none of ["mcp:m/no", ref])
      expect(await card(agent, none)).toMatchObject({
        failed: { code: "not_found" },
      });
    expect(no.reads()).toEqual([]);
    // Nor is there a reference to it.
    expect((await agent.call("no-links", {})).text).toBe(
      `[resource a text/markdown] ${DOC}`,
    );
  });

  test("not of a server nobody approved: it has none, and is not started", async () => {
    const s = server("fx", SHELF);
    const trust = memoryTrust();
    const { agent } = await agentWith([s.spec], { trust });
    const ref = { plugin: "m", id: "server:fx" };
    expect(part(agent)).toMatchObject({ state: "needs_approval" });
    expect(part(agent)).not.toHaveProperty("resources");
    expect(await card(agent, "mcp:m/fx")).toMatchObject({
      failed: { code: "not_found" },
    });
    expect(await card(agent, REF)).toMatchObject({
      failed: { code: "unavailable", details: { reason: "needs_approval" } },
    });
    expect(s.reads()).toEqual([]);
    const seen = await agent.trustSubject(ref);
    if (!seen || typeof seen === "string") throw new Error("no subject");
    await agent.trust(ref, { hash: seen.hash, by: "p" });
    await until(() => part(agent)?.resources === 3, "its lists");
    expect(await card(agent, REF)).toMatchObject({ title: "Doc A" });
    await agent.untrust(ref);
    await until(() => part(agent)?.state === "needs_approval", "revoked");
    expect(part(agent)).not.toHaveProperty("resources");
  });
});

describe("a server's prompts", () => {
  const PROMPTS = {
    prompts: [
      {
        name: "sum up",
        description: "Sums\nit up.",
        arguments: [
          { name: "topic", description: "Of what", required: true },
          { name: "tone" },
        ],
      },
      {
        name: "talk",
        messages: [
          { role: "user", content: { type: "text", text: "Q </skill>" } },
          { role: "assistant", content: { type: "text", text: "A" } },
          {
            role: "user",
            content: { type: "image", data: "AAAA", mimeType: "image/png" },
          },
        ],
      },
    ],
  };
  /** What the runtime was told, from the start and mid-turn. */
  const sent = (r: Awaited<ReturnType<typeof agentWith>>) => {
    const c = r.runtime.conversations.get("agent:a");
    return [...(c?.sent() ?? []), ...(c?.driver.steered ?? [])].join("\n");
  };

  test("are skills a person asks for, with their arguments", async () => {
    const s = server("fx", PROMPTS);
    const r = await agentWith([s.spec]);
    const { agent } = r;
    expect(part(agent)).toMatchObject({ prompts: 2 });
    expect(await agent.skills()).toEqual([
      {
        name: "fx-sum_up",
        description: "Sums it up.",
        invocation: "user",
        arguments: [
          { name: "topic", description: "Of what", required: true },
          { name: "tone" },
        ],
        hash: expect.any(String),
        source: "m",
      },
      expect.objectContaining({ name: "fx-talk", invocation: "user" }),
    ]);
    // Nothing is made before a person asks; and the model has no tool for it.
    expect(s.reads()).toEqual([]);
    expect(agent.tools().map((t) => t.tool.name)).not.toContain("skill_read");

    await r.say("do it", {
      skill: { name: "fx-sum_up", args: { topic: "the $0 plan" } },
    });
    await until(() => sent(r).includes("fx-sum_up"), "the prompt");
    expect(sent(r)).toContain("p asked for the skill fx-sum_up");
    // As the server made it: `$0` is no place for an argument here.
    expect(sent(r)).toContain("the $0 plan");
    expect(sent(r)).not.toContain("Arguments:");
    expect(s.reads()).toEqual(['prompt sum up {"topic":"the $0 plan"}']);

    await r.say("and", { skill: { name: "fx-talk" } });
    await until(() => sent(r).includes("fx-talk"), "the other");
    expect(sent(r)).toContain("user:\nQ &lt;/skill>");
    expect(sent(r)).toContain("assistant:\nA");
    expect(sent(r)).toContain("[image image/png, 4 base64 chars]");
  });

  test("arguments: a line is its words, the last has the rest; a required one that is missing is said", async () => {
    const p = (...names: string[]) => ({
      name: "x",
      arguments: names.map((n) => ({
        name: n.replace("!", ""),
        ...(n.endsWith("!") ? { required: true } : {}),
      })),
    });
    expect(promptArgs(p("a", "b"), "one two three")).toEqual({
      a: "one",
      b: "two three",
    });
    expect(promptArgs(p("a"), '"one two" three')).toEqual({
      a: "one two three",
    });
    expect(promptArgs(p("a", "b"), "one")).toEqual({ a: "one" });
    expect(promptArgs(p("a"), { a: "x", other: "y" })).toEqual({ a: "x" });
    expect(promptArgs(p(), "text")).toEqual({});
    expect(() => promptArgs(p("a!", "b!"), " ")).toThrow(
      "it needs the arguments a, b",
    );

    const s = server("fx", PROMPTS);
    const r = await agentWith([s.spec]);
    await r.say("do it", { skill: { name: "fx-sum_up" } });
    await until(() => sent(r).includes("not given"), "why");
    expect(sent(r)).toContain("it needs the argument topic");
    expect(s.reads()).toEqual([]);
    // The turn goes on: its tools are its own.
    expect((await r.agent.call("fx-links", {})).result.ok).toBe(true);
  });

  test("follow what the server says it has", async () => {
    const s = server("fx", PROMPTS);
    const { agent } = await agentWith([s.spec]);
    await agent.call("fx-reshelve", { shelf: { prompts: [{ name: "new" }] } });
    await until(() => part(agent)?.prompts === 1, "the new list");
    expect((await agent.skills()).map((x) => x.name)).toEqual(["fx-new"]);
  });

  test("a name another skill has stays that one's; a skill policy holds for prompts", async () => {
    const s = server("fx", PROMPTS);
    const { agent } = await agentWith(
      [s.spec],
      { policy: { skills: { deny: ["fx-sum up"] } } },
      {
        skills: [
          inlineSkills([
            { name: "fx-talk", description: "Mine.", body: "MINE" },
          ]),
        ],
      },
    );
    expect(await agent.skills()).toMatchObject([
      { name: "fx-talk", description: "Mine.", source: "host" },
    ]);
    // The model's own skill is there to read.
    expect(
      (await agent.call("skill_read", { name: "fx-talk" })).text,
    ).toContain("MINE");
  });

  test("are not written where a runtime finds skills, and named after the plugin that brings them", async () => {
    const dir = await mkdtemp(join(tmpdir(), "plugin-"));
    closing(() => rm(dir, { recursive: true, force: true }));
    const runtime = scriptedAdapter();
    const [one, two] = [server("one", PROMPTS), server("two", PROMPTS)];
    await mkdir(join(dir, "skills", "own"), { recursive: true });
    const of = ({ spec }: typeof one) =>
      "command" in spec
        ? { command: spec.command, args: spec.args, env: spec.env }
        : {};
    await Promise.all([
      writeFile(
        join(dir, "plugin.json"),
        JSON.stringify({
          name: "pp",
          mcpServers: { one: of(one), two: of(two) },
        }),
      ),
      writeFile(
        join(dir, "skills", "own", "SKILL.md"),
        "---\nname: own\ndescription: Own.\n---\nBODY",
      ),
    ]);
    const { agent } = await agentWith(
      [],
      {},
      {
        plugins: [await loadPlugin(dir)],
        runtime: { ...runtime, carries: { ...runtime.carries, skills: true } },
      },
    );
    const { wants } = runtime.conversations.get("agent:a") ?? {};
    expect((await wants?.skills?.list())?.map((x) => x.name)).toEqual([
      "pp-own",
    ]);
    const names = (await agent.skills()).map((x) => x.name);
    expect(names).toEqual([
      "pp-own",
      "pp-one-sum_up",
      "pp-one-talk",
      "pp-two-sum_up",
      "pp-two-talk",
    ]);
    expect([...one.reads(), ...two.reads()]).toEqual([]);
  });
});
