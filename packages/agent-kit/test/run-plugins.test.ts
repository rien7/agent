import { describe, expect, test } from "bun:test";
import {
  createInbox,
  createMemoryStore,
  type FileUse,
  findAttachment,
} from "@rien7/agent-inbox";
import {
  createMemoryStore as createNoteStore,
  narrowSpace,
  openMemory,
} from "@rien7/agent-memory";
import {
  defineTool,
  holdWhen,
  ok,
  s,
  type ToolPolicy,
} from "@rien7/agent-tools";
import {
  type AgentPlugin,
  answerAsk,
  asksIn,
  inboxApprove,
  memoryKv,
  type RunSpec,
  type TurnScope,
  withPrefix,
} from "../src/index.ts";
import { agentPeers } from "../src/plugins/agent-peers.ts";
import { asks } from "../src/plugins/asks.ts";
import { contacts } from "../src/plugins/contacts.ts";
import { type CrewPluginOptions, crew } from "../src/plugins/crew.ts";
import { journal } from "../src/plugins/journal.ts";
import { type MemoryPluginOptions, memory } from "../src/plugins/memory.ts";
import { reminders } from "../src/plugins/reminders.ts";
import { fast, pause, say, stream, texts, until, world } from "./runs-world.ts";

type World = Awaited<ReturnType<typeof world>>;
/** A turn of a run, by a message in its stream. */
async function turnOf(w: World, run: string | null, text = "go") {
  await say(w.inbox, run === null ? "main" : `${run}/1`, text);
  await until(() => w.running(run), `a turn of ${run ?? "main"}`);
  return w.at(run);
}
const resultOf = <T>(r: { result: unknown }) =>
  (r.result as { value: T }).value;
const names = (w: World, run: string | null) =>
  w.at(run).tools.map((t) => t.tool.name);

describe("crew by run", () => {
  const save = defineTool({
    name: "save",
    description: "Save a note.",
    input: s.object({ text: s.string() }),
    effect: "write",
    run: ({ text }) => ok({ text }, `saved ${text}`),
  });
  async function team(
    o: CrewPluginOptions = {},
    asksAt: RunSpec["asks"] | null = { where: "main" },
  ) {
    const inbox = createInbox({ store: createMemoryStore() });
    const approvals = inboxApprove({ inbox, store: memoryKv() });
    const plugin = crew({ run: { ...fast.run, wake: fast.wake }, ...o });
    const w = await world({
      inbox,
      approve: approvals.approve,
      plugins: [plugin],
      spec: () => ({
        plugins: ["crew"],
        ...(asksAt ? { asks: asksAt } : {}),
      }),
    });
    await w.agent.start();
    const start = async (run: string | null, title: string, more = {}) =>
      resultOf<{ id: string; run?: string }>(
        await w.at(run).call("task_start", { title, brief: "do", ...more }),
      );
    const worker = async (task: string) => {
      await until(
        () =>
          (w.runtime.conversations.get(`task:${task}`)?.sent().length ?? 0) > 0,
        "worker",
      );
      const c = w.runtime.conversations.get(`task:${task}`);
      if (!c) throw new Error("no worker");
      return c;
    };
    return {
      ...w,
      plugin,
      start,
      worker,
      async stop() {
        await w.agent.close();
        approvals.close();
      },
    };
  }

  test("a run has the tasks it started and the main run all; its news wakes it and no other", async () => {
    const w = await team();
    await turnOf(w, "x");
    await turnOf(w, "y");
    await turnOf(w, null);
    const a = await w.start("x", "of x");
    const b = await w.start("y", "of y");
    const c = await w.start(null, "of main");
    expect([a.run, b.run, c.run]).toEqual(["x", "y", undefined]);
    const list = async (run: string | null) =>
      (await w.at(run).call("task_list", {})).text;
    expect(await list("x")).toContain("of x");
    expect(await list("x")).not.toContain("of y");
    expect(await list("x")).not.toContain("of main");
    const all = await list(null);
    expect(all).toMatch(/\{x\} of x/);
    expect(all).toMatch(/\{y\} of y/);
    expect(all).toMatch(/\] of main/);
    // Another's is not there for it.
    for (const task of [b.id, c.id])
      for (const [tool, input] of [
        ["task_send", { task, text: "hm" }],
        ["task_stop", { task }],
      ] as const)
        expect((await w.at("x").call(tool, input)).result).toMatchObject({
          error: { code: "not_found" },
        });
    expect(
      w.agent
        .activity()
        .work.filter((x) => x.plugin === "crew")
        .map((x) => [x.title, x.run])
        .sort(),
    ).toEqual([
      ["of main", undefined],
      ["of x", "x"],
      ["of y", "y"],
    ]);
    for (const run of ["x", "y", null]) {
      await w.at(run).call("message_post", { text: "ok" });
      await w.end(run);
    }
    const before = {
      y: w.at("y").sent().length,
      main: w.at(null).sent().length,
    };
    await (await w.worker(a.id)).call("task_report", {
      status: "done",
      text: "the result",
    });
    await until(() => w.running("x"), "x told");
    expect(w.at("x").sent().at(-1)).toContain("the result");
    await pause(40);
    expect(w.at("y").sent().length).toBe(before.y);
    expect(w.at(null).sent().length).toBe(before.main);
    await w.stop();
  });

  test("the main run steers another's task: that run is told, and what it has read stays", async () => {
    const w = await team();
    await turnOf(w, "x");
    const t = await w.start("x", "of x");
    const c = await w.worker(t.id);
    await c.call("task_report", { status: "progress", text: "half" });
    const seen = await w.inbox.cursor("a", t.id);
    await turnOf(w, null);
    // Something it has not read holds nothing of the main run's.
    const sent = await w.at(null).call("task_send", {
      task: t.id,
      text: "faster",
    });
    expect(sent.text).toContain("Sent.");
    expect((await w.inbox.cursor("a", t.id)).seen).toBe(seen.seen);
    await until(() => c.driver.steered.join().includes("faster"), "the worker");
    await w.at("x").call("message_post", { text: "ok" });
    await w.end("x");
    const turns = w.at("x").sent().length;
    await w.at(null).call("task_stop", { task: t.id, reason: "enough" });
    await until(() => w.at("x").sent().length > turns, "x told");
    expect((await w.plugin.crew().get(t.id))?.status).toBe("cancelled");
    expect(w.at("x").sent().at(-1)).toContain("enough");
    await w.stop();
  });

  test("what a worker asks goes to the run that sent it, and to no people; the texts say so", async () => {
    const w = await team();
    await turnOf(w, "x");
    const t = await w.start("x", "of x");
    await w.at("x").call("message_post", { text: "ok" });
    await w.end("x");
    await (await w.worker(t.id)).call("task_report", {
      status: "question",
      text: "which one?",
    });
    await until(() => w.running("x"), "x asked");
    expect((await w.plugin.crew().get(t.id))?.status).toBe("question");
    for (const id of ["x/1", "main"])
      expect(await asksIn(w.inbox, id)).toEqual([]);
    await turnOf(w, null);
    const main = await w.start(null, "of main");
    await (await w.worker(main.id)).call("task_report", {
      status: "question",
      text: "and this?",
    });
    await until(
      async () => (await asksIn(w.inbox, "main")).length === 1,
      "people asked",
    );
    const opening = (run: string | null) =>
      JSON.stringify(w.at(run).host.opens[0]?.opening ?? "");
    expect(opening("x")).toContain("Workers reach nobody but you");
    expect(opening(null)).toContain("What a worker asks goes");
    await w.stop();
  });

  const held = {
    tools: [save],
    toolPolicies: [
      holdWhen<TurnScope>({
        match: (t) => t.name === "save",
        reason: "writes are confirmed",
      }),
    ],
  };
  test("its workers' approvals are asked where the run's are, for the run's own; with nowhere, refused", async () => {
    const w = await team({ worker: held });
    await turnOf(w, "x");
    const t = await w.start("x", "of x");
    const c = await w.worker(t.id);
    expect((await c.call("save", { text: "n" })).text).toContain(
      "A person was asked",
    );
    expect(await asksIn(w.inbox, "x/1")).toEqual([]);
    const [ask] = await asksIn(w.inbox, "main");
    if (!ask) throw new Error("no ask");
    expect(ask.ask.home?.stream).toBe(t.id);
    await answerAsk(w.inbox, "main", {
      ask: ask.ask,
      seq: ask.seq,
      by: "p",
      choice: "allow",
    });
    await until(
      async () => (await texts(w.inbox, t.id)).join().includes("was allowed"),
      "told in the task",
    );
    expect((await c.call("save", { text: "n" })).text).toBe("saved n");
    await w.stop();

    const none = await team({ worker: held }, null);
    await turnOf(none, "x");
    const u = await none.start("x", "of x");
    expect(
      (await (await none.worker(u.id)).call("save", { text: "n" })).result,
    ).toMatchObject({ error: { code: "denied" } });
    for (const id of ["x/1", "main"])
      expect(await asksIn(none.inbox, id)).toEqual([]);
    await none.stop();
  });

  test("workers and profiles by task: each run's get what fits it", async () => {
    const tool = (name: string) =>
      defineTool({
        name,
        description: name,
        input: s.object({}),
        effect: "read",
        run: () => ok({}),
      });
    const w = await team({
      worker: (t) => ({ tools: [tool(`for_${t.run ?? "main"}`)] }),
      profiles: {
        kind: {
          description: "a kind",
          of: (t) => ({ tools: [tool(`kind_${t.run ?? "main"}`)] }),
        },
      },
    });
    await turnOf(w, "x");
    await turnOf(w, null);
    const a = await w.start("x", "a", { profile: "kind" });
    const b = await w.start(null, "b");
    const has = async (id: string) =>
      (await w.worker(id)).tools.map((t) => t.tool.name);
    expect(await has(a.id)).toEqual(
      expect.arrayContaining(["for_x", "kind_x", "task_report"]),
    );
    expect(await has(b.id)).toContain("for_main");
    expect(await has(b.id)).not.toContain("kind_main");
    expect((await w.worker(a.id)).meta).toMatchObject({
      task: { id: a.id, run: "x" },
      profile: "kind",
    });
    expect((await w.worker(b.id)).meta?.task).not.toHaveProperty("run");
    await w.stop();
  });

  test("one level, also where the plugins are given by task", async () => {
    const w = await team({ worker: () => ({ plugins: [crew()] }) });
    await turnOf(w, null);
    const t = await w.start(null, "a");
    const task = await w.plugin.crew().get(t.id);
    expect(task).toMatchObject({ status: "failed" });
    expect(task?.last).toContain("workers do not start workers");
    await w.stop();
  });
});

describe("reminders by run", () => {
  test("each has its own, the main run all; when due it wakes the run that set it", async () => {
    // The host's one stream is the main run's.
    const w = await world({
      plugins: [reminders({ stream: "main" })],
      spec: () => ({ plugins: ["reminders"] }),
    });
    await w.agent.start();
    for (const run of ["x", "y", null]) await turnOf(w, run);
    const at = new Date(Date.now() + 3_600_000).toISOString();
    const set = async (run: string | null, text: string, when = at) =>
      resultOf<{ id: string; stream: string; run?: string }>(
        await w.at(run).call("remind", { at: when, text }),
      );
    const x = await set("x", "x later");
    const y = await set("y", "y later");
    const m = await set(null, "main later");
    expect([x, y, m].map((r) => [r.stream, r.run])).toEqual([
      ["x/1", "x"],
      ["y/1", "y"],
      ["main", undefined],
    ]);
    const list = async (run: string | null) =>
      (await w.at(run).call("reminder_list", {})).text;
    expect(await list("x")).toContain("x later");
    expect(await list("x")).not.toMatch(/y later|main later/);
    expect((await list(null)).split("\n")).toHaveLength(3);
    expect(
      (await w.at("x").call("reminder_cancel", { id: y.id })).result,
    ).toMatchObject({ error: { code: "not_found" } });
    expect(await list("y")).toContain("y later");
    await w.at("x").call("reminder_cancel", { id: x.id });
    await w.at(null).call("reminder_cancel", { id: y.id });
    expect((await list(null)).split("\n")).toHaveLength(1);

    await set("x", "now", new Date(Date.now() + 60).toISOString());
    for (const run of ["x", "y", null]) {
      await w.at(run).call("message_post", { text: "ok" });
      await w.end(run);
    }
    const main = w.at(null).sent().length;
    await until(() => w.running("x"), "x reminded");
    expect(w.at("x").sent().at(-1)).toContain("now");
    expect(w.at(null).sent().length).toBe(main);
    await w.agent.close();
  });
});

describe("memory by run", () => {
  const attribution = {
    kind: "turn" as const,
    id: "t",
    author: "agent" as const,
    at: "2030-01-01T00:00:00.000Z",
  };
  const notes = async (docs: Record<string, string>) => {
    const space = openMemory({ store: createNoteStore() });
    for (const [key, text] of Object.entries(docs))
      await space.write(key, text, attribution);
    return space;
  };
  async function remembering(o: MemoryPluginOptions) {
    const plugin = memory(o);
    const w = await world({
      plugins: [plugin],
      spec: () => ({ plugins: ["memory"] }),
    });
    await w.agent.start();
    return { ...w, plugin };
  }

  test("each has what `forRun` gives it; nothing given, no notes and no tools", async () => {
    const own = await notes({
      "MEMORY.md": "the main entry",
      "open.md": "for all",
      "closed.md": "for one",
    });
    const shared = await notes({ "MEMORY.md": "shared entry", "s.md": "one" });
    const w = await remembering({
      space: own,
      spaces: [{ name: "shared", space: shared }],
      forRun: (run) =>
        run === "x"
          ? {
              space: narrowSpace(own, {
                read: (k) => k === "open.md",
                write: () => false,
                entry: "open.md",
              }),
            }
          : run === "y"
            ? { spaces: [{ name: "shared", space: shared }] }
            : null,
    });
    for (const run of ["x", "y", "z", null]) {
      if (run === "z") await w.inbox.saveStream(stream("z/1"));
      await turnOf(w, run);
    }
    const opening = (run: string | null) =>
      JSON.stringify(w.at(run).host.opens[0]?.opening ?? "");
    expect(opening(null)).toContain("the main entry");
    expect(opening("x")).toContain("for all");
    expect(opening("x")).not.toMatch(/the main entry|closed/);
    expect(opening("y")).toContain("- shared");
    expect(opening("y")).not.toMatch(/the main entry|closed|open\.md/);
    const read = async (run: string, input: object) =>
      (await w.at(run).call("memory_read", input)).text;
    expect(await read("x", { key: "open.md" })).toContain("for all");
    expect(await read("x", { key: "closed.md" })).not.toContain("for one");
    expect(await read("y", { key: "s.md", space: "shared" })).toContain("one");
    // It has no notes of its own, and can keep none.
    expect(await read("y", { key: "open.md" })).not.toContain("for all");
    expect(
      (await w.at("y").call("memory_write", { key: "n.md", content: "n" }))
        .result.ok,
    ).toBe(false);
    expect(names(w, "z").filter((n) => n.startsWith("memory_"))).toEqual([]);
    await w.agent.close();
  });

  test("what a session was given of a space is kept for each run", async () => {
    const shared = await notes({ "MEMORY.md": "entry", "s.md": "one" });
    const spaces = [{ name: "shared", space: shared }];
    const w = await remembering({ spaces, forRun: () => ({ spaces }) });
    for (const run of ["x", "y"]) await turnOf(w, run);
    await w.at("x").call("memory_read", { key: "s.md", space: "shared" });
    expect(await w.plugin.read("shared", "s.md", { run: "z" })).toBeNull();
    await shared.write("s.md", "changed since", attribution);
    for (const run of ["x", "y"]) {
      await w.at(run).call("message_post", { text: "ok" });
      await w.end(run);
      await turnOf(w, run, "more");
    }
    expect(w.at("x").sent().at(-1)).toContain("changed since");
    expect(w.at("y").sent().at(-1)).not.toContain("changed since");
    // Given by the host to one session, it is that one's.
    expect(
      (await w.plugin.read("shared", "s.md", { run: "y" }))?.content,
    ).toContain("changed since");
    await w.agent.close();
  });

  test("upkeep is the main run's: another's turns bring no hint, its streams no evidence", async () => {
    const own = await notes({ "MEMORY.md": "entry" });
    const evidence: string[] = [];
    const w = await remembering({
      space: own,
      upkeep: {
        job: {
          execute: async (stage) => {
            evidence.push(...stage.job.evidence.map((e) => e.text));
            return undefined;
          },
        },
      },
      forRun: () => ({}),
    });
    await turnOf(w, "x", "said to x");
    await turnOf(w, null, "said to main");
    await w.plugin.upkeep();
    expect(evidence).toEqual(["said to main"]);
    await w.agent.close();
  });
});

describe("the other plugins by run", () => {
  test("ask_person: a run asks in its own streams, and what it asked stays its own once answered", async () => {
    const w = await world({
      plugins: [asks()],
      spec: () => ({ plugins: ["asks"] }),
    });
    await w.agent.start();
    const x = await turnOf(w, "x");
    const q = { question: "which?", options: ["a", "b"] };
    expect(
      (await x.call("ask_person", { ...q, target: "inbox:stream/main" }))
        .result,
    ).toMatchObject({ error: { code: "not_found" } });
    await x.call("ask_person", q);
    await w.end("x");
    const [ask] = await asksIn(w.inbox, "x/1");
    if (!ask) throw new Error("no ask");
    await answerAsk(w.inbox, "x/1", {
      ask: ask.ask,
      seq: ask.seq,
      by: "p",
      choice: "1",
    });
    await until(
      async () => (await texts(w.inbox, "x/1")).join().includes("→ a"),
      "shown as answered",
    );
    await until(() => w.running("x"), "x answered");
    // It is no news from elsewhere to it.
    await w.end("x");
    await turnOf(w, "x", "more");
    expect(w.at("x").sent().join("\n")).not.toContain(
      "from another conversation of yours",
    );
    await w.agent.close();
  });

  test("contacts: a run sees its own conversations with them, and writes in no other's", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    const talk = (id: string, name: string) => ({
      id,
      kind: "chat",
      members: [
        { id: name, kind: "person" as const },
        { id: "a", kind: "agent" as const },
      ],
      bindings: [{ bridge: "b", chat: id }],
    });
    await inbox.saveStream(talk("n", "Nell"));
    await inbox.saveStream(talk("x/o", "Omar"));
    const contact = (name: string) => ({
      name,
      description: name,
      kind: "person" as const,
      identities: [{ bridge: "b", id: name }],
    });
    const w = await world({
      inbox,
      plugins: [contacts({ contacts: [contact("Nell"), contact("Omar")] })],
      spec: () => ({ plugins: ["contacts"] }),
    });
    await w.agent.start();
    const x = await turnOf(w, "x");
    const list = (await x.call("contact_list", {})).text;
    expect(list).toContain("inbox:stream/x/o");
    expect(list).not.toContain("inbox:stream/n");
    const to = (contact: string) =>
      x.call("contact_send", { contact, text: "hi" });
    expect((await to("Omar")).result.ok).toBe(true);
    expect((await to("Nell")).result).toMatchObject({
      error: { code: "denied" },
    });
    expect(await texts(inbox, "x/o")).toEqual(["hi"]);
    expect(await texts(inbox, "n")).toEqual([]);
    await w.agent.close();
  });

  test("agentPeers: a turn that ended makes done what its own run read", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    const peer = (id: string) => ({
      id,
      kind: "chat",
      members: [
        { id: "peer", kind: "agent" as const },
        { id: "a", kind: "agent" as const },
      ],
      bindings: [{ bridge: "b", chat: id }],
    });
    await inbox.saveStream(peer("x/p"));
    await inbox.saveStream(peer("y/p"));
    const w = await world({
      inbox,
      writesTo: "anyone",
      plugins: [agentPeers({ readIsEnough: true })],
    });
    await w.agent.start();
    for (const id of ["x/p", "y/p"])
      await inbox.append(
        id,
        { author: "peer", body: { text: "hello" } },
        { basis: null },
      );
    await until(() => w.running("x") && w.running("y"), "both");
    const waits = async (id: string) =>
      (await inbox.list("a")).some((i) => i.stream === id && i.waiting > 0);
    expect(await waits("y/p")).toBe(true);
    await w.end("x");
    await until(async () => !(await waits("x/p")), "x's is done");
    await pause(20);
    expect(await waits("y/p")).toBe(true);
    await w.agent.close();
  });

  test("withPrefix renames what a plugin gives each run too", async () => {
    const plain: AgentPlugin = {
      name: "two",
      runs: true,
      setup: () => ({
        run: ({ id }) => ({
          tools: [
            defineTool({
              name: "whose",
              description: "whose",
              input: s.object({}),
              effect: "read",
              run: () => ok({}, `of ${id}`),
            }),
          ],
        }),
      }),
    };
    const w = await world({
      plugins: [withPrefix(plain, "p_")],
      spec: () => ({ plugins: ["two"] }),
    });
    await w.agent.start();
    await turnOf(w, "x");
    expect(names(w, "x")).toContain("p_whose");
    expect((await w.at("x").call("p_whose", {})).text).toBe("of x");
    expect(names(w, null)).toContain("p_whose");
    await w.agent.close();
  });

  test("a plugin's policies are over every run, also one that does not have it; those of its `run` over that run", async () => {
    const refuse = (reason: string): ToolPolicy<TurnScope> => ({
      id: "refuse",
      before: () => ({ deny: reason }),
    });
    const own = defineTool({
      name: "own",
      description: "Its own.",
      input: s.object({}),
      effect: "read",
      run: () => ok({}, "done"),
    });
    const w = await world({
      tools: [own],
      plugins: [
        {
          name: "strict",
          runs: true,
          setup: () => ({ toolPolicies: [refuse("by the agent's")] }),
        },
      ],
      spec: () => ({ plugins: [], tools: [own] }),
    });
    await w.agent.start();
    for (const run of ["x", null]) {
      await turnOf(w, run);
      expect((await w.at(run).call("own", {})).text).toContain(
        "by the agent's",
      );
    }
    await w.agent.close();

    const v = await world({
      tools: [own],
      plugins: [
        {
          name: "strict",
          runs: true,
          setup: () => ({
            run: () => ({ toolPolicies: [refuse("by the run's")] }),
          }),
        },
      ],
      spec: (run) => ({
        plugins: run === "x" ? ["strict"] : [],
        tools: [own],
      }),
    });
    await v.agent.start();
    for (const run of ["x", "y"]) await turnOf(v, run);
    expect((await v.at("x").call("own", {})).text).toContain("by the run's");
    expect((await v.at("y").call("own", {})).text).toBe("done");
    await v.agent.close();
  });

  test("the journal says whose each turn was", async () => {
    const book = journal();
    const w = await world({ plugins: [book] });
    await w.agent.start();
    for (const run of ["x", null]) {
      await turnOf(w, run);
      await w.at(run).call("message_post", { text: "ok" });
      await w.end(run);
    }
    await until(async () => (await book.list()).length === 2, "both kept");
    const turns = await book.list();
    expect(turns.map((t) => t.run).sort()).toEqual(["x", undefined]);
    expect(turns.every((t) => t.steps.length > 0)).toBe(true);
    await w.agent.close();
  });
});

describe("files by run", () => {
  const image = { name: "a.png", uri: "of-x", mediaType: "image/png" };
  async function rig() {
    const asked: [string, string, Omit<FileUse, "inbox">][] = [];
    const note = (what: string, uri: string, { inbox: _, ...use }: FileUse) =>
      asked.push([what, uri, use]);
    const w = await world({
      files: {
        attach: async (file, reader, use) => {
          note("attach", file, use);
          return use.run === undefined
            ? { name: file, uri: file }
            : findAttachment(use.inbox, reader, (a) => a.uri === file);
        },
        open: async (a, _reader, use) => {
          note("open", a.uri, use);
          return `/files/${a.uri}`;
        },
      },
      chat: "main",
      spec: (run) => ({ plugins: [], chat: `${run}/1` }),
    });
    await w.agent.start();
    return { ...w, asked };
  }

  test("a run sends what is attached in its own streams, and only there", async () => {
    const w = await rig();
    await say(w.inbox, "main", "for main", [{ name: "m", uri: "of-main" }]);
    await say(w.inbox, "y/1", "for y", [{ name: "y", uri: "of-y" }]);
    await say(w.inbox, "x/1", "for x", [image]);
    await until(() => w.running("x") && w.running(null), "both");
    const send = async (run: string | null, file: string, target?: string) =>
      (
        await w.at(run).call("message_post", {
          files: [file],
          ...(target ? { target: `inbox:stream/${target}` } : {}),
        })
      ).result;
    for (const file of ["of-main", "of-y", "of-none"])
      expect(await send("x", file)).toMatchObject({
        ok: false,
        error: { code: "invalid_input" },
      });
    expect(await send("x", "of-x")).toMatchObject({ ok: true });
    for (const target of ["y/1", "main"]) {
      expect(await send("x", "of-x", target)).toMatchObject({ ok: false });
      expect(await texts(w.inbox, target)).toHaveLength(1);
    }
    const [sent] = (await w.inbox.history("x/1", { after: 1, limit: 1 })) ?? [];
    expect(sent?.attachments).toEqual([image]);
    // The main run is the host's to judge as before, and says no run.
    expect(await send(null, "anything")).toMatchObject({ ok: true });
    const attached = w.asked.filter(([what]) => what === "attach");
    expect(attached[0]).toEqual([
      "attach",
      "of-main",
      { stream: "x/1", run: "x" },
    ]);
    expect(attached.at(-1)).toEqual(["attach", "anything", { stream: "main" }]);
    await w.agent.close();
  });

  test("a run opens what is in its own streams; `open` is told whose entry, for images too", async () => {
    const w = await rig();
    await say(w.inbox, "main", "for main", [{ ...image, uri: "of-main" }]);
    await until(() => w.running(null), "main");
    await say(w.inbox, "x/1", "for x", [image]);
    await until(() => w.running("x"), "x");
    expect(w.asked).toEqual([
      ["open", "of-main", { stream: "main", seq: 1 }],
      ["open", "of-x", { stream: "x/1", seq: 1, run: "x" }],
    ]);
    expect(w.at("x").host.sends[0]?.images?.[0]?.path).toBe("/files/of-x");
    w.asked.length = 0;
    const open = async (run: string | null, target: string) =>
      (
        await w.at(run).call("attachment_open", {
          seq: 1,
          target: `inbox:stream/${target}`,
        })
      ).result;
    expect(await open("x", "main")).toMatchObject({
      ok: false,
      error: { code: "not_found" },
    });
    expect(w.asked).toEqual([]);
    expect(await open("x", "x/1")).toMatchObject({ ok: true });
    expect(await open(null, "x/1")).toMatchObject({ ok: true });
    expect(w.asked).toEqual([
      ["open", "of-x", { stream: "x/1", seq: 1, run: "x" }],
      ["open", "of-x", { stream: "x/1", seq: 1 }],
    ]);
    await w.agent.close();
  });
});
