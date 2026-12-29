import { Database } from "bun:sqlite";
import { describe, expect, test } from "bun:test";
import { mkdir, mkdtemp, readFile, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PGlite } from "@electric-sql/pglite";
import {
  createInbox,
  createMemoryStore,
  type Stream,
} from "@rien7/agent-inbox";
import {
  type AgentPlugin,
  createAgent,
  inlineSkills,
  kvSkills,
  memoryKv,
  parseSkillMd,
  pgKv,
  skillMd,
  sqliteKv,
} from "../src/index.ts";
import { crew } from "../src/plugins/crew.ts";
import { memory } from "../src/plugins/memory.ts";
import { dirSkills, SKILLS_MANIFEST, writeSkills } from "../src/skills-fs.ts";
import { scriptedAdapter } from "../src/testing.ts";
import { skillStoreContract } from "../src/testkit.ts";

// Awaited before any test: starting one takes seconds, which would count
// against the first test's timeout.
const pglite = await PGlite.create();
let pgN = 0;

describe.each([
  ["memory", async () => kvSkills(memoryKv())],
  ["sqlite", async () => kvSkills(sqliteKv({ db: new Database(":memory:") }))],
  [
    "pg",
    async () => kvSkills(await pgKv({ client: pglite, prefix: `s${pgN++}_` })),
  ],
] as const)("skill store contract: %s", (_name, make) => {
  skillStoreContract((name, fn) => test(name, fn), make);
});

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
const CHAT: Stream = {
  id: "chat",
  kind: "chat",
  members: [
    { id: "p", kind: "person" },
    { id: "a", kind: "agent" },
  ],
  bindings: [],
};
const fast = {
  wake: { quietMs: 5, maxWaitMs: 20 },
  run: { noticeMs: 5, tickMs: 0 },
};
const skill = (name: string, body = `How to ${name}.`) => ({
  name,
  description: `When asked to ${name}.`,
  body,
});

describe("SKILL.md", () => {
  test("round-trips; quoted and folded descriptions; other keys kept", () => {
    const text = skillMd({
      name: "x",
      description: 'Says "hi": twice',
      body: "Body\n",
    });
    expect(parseSkillMd(text)).toEqual({
      name: "x",
      description: 'Says "hi": twice',
      body: "Body\n",
      extra: {},
    });
    const folded = parseSkillMd(
      "---\nname: y\ndescription: >\n  one\n  two\nlicense: MIT\n---\nB",
    );
    expect(folded).toMatchObject({
      name: "y",
      description: "one two",
      body: "B",
      extra: { license: "MIT" },
    });
    expect(parseSkillMd("no frontmatter")).toBeNull();
  });
});

describe("skills on disk", () => {
  test("dirSkills reads folders, files beside SKILL.md; skips what does not parse", async () => {
    const dir = await mkdtemp(join(tmpdir(), "skills-"));
    await mkdir(join(dir, "report", "templates"), { recursive: true });
    await writeFile(
      join(dir, "report", "SKILL.md"),
      skillMd(skill("make-report")),
    );
    await writeFile(join(dir, "report", "templates", "t.md"), "# T");
    await writeFile(join(dir, "report", "logo.png"), new Uint8Array([1, 2]));
    await mkdir(join(dir, "broken"));
    await writeFile(join(dir, "broken", "SKILL.md"), "nothing");
    const skipped: string[] = [];
    const src = dirSkills(dir, { onSkip: (f) => skipped.push(f) });
    expect((await src.list()).map((m) => m.name)).toEqual(["make-report"]);
    expect(skipped).toEqual(["broken"]);
    const d = await src.read("make-report");
    expect(d?.files?.["templates/t.md"]).toBe("# T");
    expect(d?.files?.["logo.png"]).toBeInstanceOf(Uint8Array);

    // Unchanged folders are not read again (the same doc); an edit shows.
    expect(await src.read("make-report")).toBe(d);
    await writeFile(join(dir, "report", "templates", "t.md"), "# T, longer");
    const edited = await src.read("make-report");
    expect(edited?.files?.["templates/t.md"]).toBe("# T, longer");
    await writeFile(join(dir, "report", "SKILL.md"), skillMd(skill("renamed")));
    expect(await src.read("make-report")).toBeNull();
    expect((await src.list()).map((m) => m.name)).toEqual(["renamed"]);
  });

  test("writeSkills changes only its own folders, rewrites only what changed", async () => {
    const dir = await mkdtemp(join(tmpdir(), "skills-"));
    await mkdir(join(dir, "mine"));
    await writeFile(join(dir, "mine", "SKILL.md"), "the user's own");
    const docs = async (...xs: ReturnType<typeof skill>[]) => {
      const src = inlineSkills(xs);
      return Promise.all(
        (await src.list()).map(async (m) => {
          const d = await src.read(m.name);
          if (!d) throw new Error(`no ${m.name}`);
          return d;
        }),
      );
    };
    const first = await writeSkills(
      dir,
      await docs(skill("a"), skill("b"), skill("mine")),
    );
    expect(first).toEqual({
      written: ["a", "b"],
      removed: [],
      skipped: ["mine"],
    });
    expect(await readFile(join(dir, "a", "SKILL.md"), "utf8")).toContain(
      "How to a.",
    );
    const again = await writeSkills(
      dir,
      await docs(skill("a"), skill("b", "New.")),
    );
    expect(again).toEqual({ written: ["b"], removed: [], skipped: [] });
    const last = await writeSkills(dir, await docs(skill("b", "New.")));
    expect(last.removed).toEqual(["a"]);
    expect(await readFile(join(dir, "mine", "SKILL.md"), "utf8")).toBe(
      "the user's own",
    );
    expect(
      JSON.parse(await readFile(join(dir, SKILLS_MANIFEST), "utf8")).skills,
    ).toEqual({ b: expect.any(String) });
  });
});

const giving = (
  name: string,
  parts: Awaited<ReturnType<AgentPlugin["setup"]>>,
): AgentPlugin => ({
  name,
  setup: () => parts,
});

describe("skills and instructions in an agent", () => {
  test("without native skills: a catalog in the opening and skill_read; instructions first", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(CHAT);
    const store = kvSkills(memoryKv());
    await store.put(skill("from-db"));
    const runtime = scriptedAdapter();
    const agent = await createAgent({
      id: "a",
      inbox,
      runtime,
      chat: "chat",
      instructions: "HOST RULES",
      skills: [skill("inline-one"), store],
      plugins: [
        giving("helper", {
          instructions: () => "HELPER MECHANISM",
          skills: [skill("helper-way", "Step one.\nStep two.")],
        }),
      ],
      ...fast,
    });
    await agent.start();
    await inbox.append(
      "chat",
      { author: "p", body: { text: "hi" } },
      { basis: null },
    );
    await until(() => agent.run.current()?.state === "active", "turn");
    const c = runtime.conversations.get("agent:a");
    const opening = c?.host.opens[0]?.opening;
    const text = opening?.kind === "option" ? opening.text : "";
    // Instructions come first: the host's, then each plugin's, then the catalog.
    expect(text.indexOf("instructions.host")).toBeLessThan(
      text.indexOf("instructions.helper"),
    );
    expect(text.indexOf("HELPER MECHANISM")).toBeLessThan(
      text.indexOf("skills.catalog"),
    );
    expect(text).toContain("- from-db: When asked to from-db.");
    expect(text).toContain("- helper-way:");
    expect(text).toContain("- inline-one:");
    const read = await agent.call("skill_read", { name: "helper-way" });
    expect(read.text).toContain("Step two.");
    expect(
      (await agent.call("skill_read", { name: "nope" })).result,
    ).toMatchObject({
      ok: false,
      error: { code: "not_found" },
    });
    c?.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => agent.run.current() === null, "idle");
    await agent.close();
  });

  test("crew and memory bring their instructions and skills; each can be turned off", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(CHAT);
    const runtime = scriptedAdapter();
    const agent = await createAgent({
      id: "a",
      inbox,
      runtime,
      chat: "chat",
      plugins: [memory(), crew({ prefix: "x_" })],
      ...fast,
    });
    await agent.start();
    await inbox.append(
      "chat",
      { author: "p", body: { text: "hi" } },
      { basis: null },
    );
    await until(() => agent.run.current()?.state === "active", "turn");
    const opening =
      runtime.conversations.get("agent:a")?.host.opens[0]?.opening;
    const text = opening?.kind === "option" ? opening.text : "";
    expect(text).toContain("instructions.memory");
    expect(text).toContain("x_task_start gives it to a worker");
    expect(text).toContain("- crew-delegation:");
    expect(text).toContain("- memory-notes:");
    expect(
      (await agent.call("skill_read", { name: "crew-delegation" })).text,
    ).toContain("x_task_send");
    await agent.close();

    const quiet = await createAgent({
      id: "a",
      inbox,
      runtime: scriptedAdapter(),
      plugins: [
        memory({ instructions: false, skill: false }),
        crew({ instructions: false, skill: false }),
      ],
    });
    expect(quiet.tools().map((t) => t.tool.name)).not.toContain("skill_read");
    await quiet.close();
  });

  test("two skills with one name fail assembly", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    await expect(
      createAgent({
        id: "a",
        inbox,
        runtime: scriptedAdapter(),
        skills: [skill("same")],
        plugins: [giving("p", { skills: [skill("same")] })],
      }),
    ).rejects.toThrow("two skills are named same");
  });
});
