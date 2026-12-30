import { describe, expect, test } from "bun:test";
import { memoryContextStore } from "@rien7/agent-context";
import {
  createInbox,
  createMemoryStore,
  type Stream,
} from "@rien7/agent-inbox";
import { memoryRunStore } from "@rien7/agent-run";
import { createTelemetry, memorySink } from "@rien7/agent-telemetry";
import { defineTool, ok, s } from "@rien7/agent-tools";
import {
  type AgentPlugin,
  createAgent,
  memoryKv,
  type PluginRun,
  type TurnScope,
} from "../src/index.ts";
import { keepRuns, type OpenedRun } from "../src/runs.ts";
import { scriptedAdapter } from "../src/testing.ts";
import {
  fast,
  pause,
  runOf,
  say,
  stream,
  texts,
  until,
  world,
} from "./runs-world.ts";

const OTHER = "from another conversation of yours";
const times = (text: string, part: string) => text.split(part).length - 1;

const namesOf = (c: { tools: readonly { tool: { name: string } }[] }) =>
  c.tools.map((t) => t.tool.name).sort();

describe("runs", () => {
  test("each stream wakes the run it is for; two have turns at once, apart", async () => {
    const w = await world();
    await w.agent.start();
    expect(w.agent.runs().map((r) => r.id)).toEqual([null]);
    await say(w.inbox, "x/1", "for x");
    await say(w.inbox, "main", "for main");
    await until(() => w.running("x") && w.running(null), "both");
    expect(w.at("x").sent()[0]).toContain("for x");
    expect(w.at("x").sent()[0]).not.toContain("for main");
    expect(w.at(null).sent()[0]).not.toContain("for x");
    await w.at("x").call("message_post", { text: "x says" });
    await w.at(null).call("message_post", { text: "main says" });
    expect(await texts(w.inbox, "x/1")).toEqual(["for x", "x says"]);
    expect(await texts(w.inbox, "main")).toEqual(["for main", "main says"]);
    await w.end("x");
    await w.end(null);
    const ends = w.events.flatMap((e) =>
      e.kind === "turn_ended"
        ? [["main", e.end.posts.length, e.next]]
        : e.kind === "run" && e.event.kind === "turn_ended"
          ? [[e.run, e.event.end.posts.length, e.event.next]]
          : [],
    );
    // Each its own posts, and no reminder to answer.
    expect(ends).toEqual([
      ["x", 1, null],
      ["main", 1, null],
    ]);
    // What a run wrote says so; what the main one wrote does not.
    const [, byX] = await w.inbox.history("x/1", { limit: 5 });
    const [, byMain] = await w.inbox.history("main", { limit: 5 });
    expect(byX?.data).toEqual({ run: "x" });
    expect(byMain?.data).toBeUndefined();
    const state = w.agent.activity();
    expect(state.runs?.map((r) => [r.run, r.state, r.runtimeTools])).toEqual([
      ["x", "open", undefined],
    ]);
    await w.agent.close();
    expect(w.at("x").closed).toBe(true);
    expect(w.agent.activity().runs).toEqual([]);
  });

  test("a run has what it was given by name, and nothing else", async () => {
    const tool = (name: string, effect: "read" | "write" = "read") =>
      defineTool({
        name,
        description: name,
        input: s.object({}),
        effect,
        run: () => ok({}, `ran ${name}`),
      });
    const plug = (
      name: string,
      parts: Awaited<ReturnType<AgentPlugin["setup"]>>,
      runs = true,
    ): AgentPlugin => ({
      name,
      ...(runs ? { runs: true as const } : {}),
      setup: () => parts,
    });
    const page = (id: string) => ({
      id,
      blocks: async () => [
        {
          id: `${id}.all`,
          source: id,
          delivery: "stable" as const,
          text: `the page of ${id}`,
        },
      ],
    });
    const w = await world({
      instructions: "words of the agent",
      tools: [tool("agent_tool")],
      plugins: [
        plug("notes", {
          instructions: "words of notes",
          sources: [page("notes")],
          tools: [
            tool("note_read"),
            tool("note_write", "write"),
            {
              tools: [tool("note_find")],
              scope: (t: TurnScope) => t,
              exposure: "discover",
            },
          ],
        }),
        plug("secret", {
          instructions: "words of secret",
          sources: [page("secret")],
          tools: [
            tool("secret_read"),
            {
              tools: [tool("secret_find")],
              scope: (t: TurnScope) => t,
              exposure: "discover",
            },
          ],
        }),
        plug("single", {}, false),
      ],
      spec: (run) =>
        run === "x"
          ? {
              plugins: ["notes"],
              allowTool: (t) => t.effect === "read",
              instructions: "words for x",
              tools: [tool("own_write", "write")],
              runtimeTools: ["Look"],
            }
          : { plugins: ["single"] },
    });
    await w.agent.start();
    await say(w.inbox, "main", "a word only main has");
    await until(() => w.running(null), "main");
    const x = await w.agent.openRun("x");
    expect(
      x
        .tools()
        .map((t) => t.tool.name)
        .sort(),
    ).toEqual(
      [
        "context_read",
        "context_resolve",
        "context_search",
        "domain_open",
        "inbox_check",
        "inbox_done",
        "inbox_read",
        "message_post",
        "note_read",
        "own_write",
        "tool_call",
        "tool_describe",
        "tools_search",
      ].sort(),
    );
    expect(x.domains().map((d) => [d.name, d.tools])).toEqual([["notes", 1]]);
    await say(w.inbox, "x/1", "hello");
    await until(() => w.running("x"), "x");
    const opened = JSON.stringify([w.at("x").host.opens, w.at("x").sent()]);
    for (const has of ["words of notes", "words for x", "the page of notes"])
      expect(opened).toContain(has);
    for (const not of [
      "words of the agent",
      "secret",
      "agent_tool",
      "only main",
    ])
      expect(opened).not.toContain(not);
    // Another's stream is not there to read, search or write.
    const call = async (name: string, input: unknown) =>
      (await w.at("x").call(name, input)).result;
    const code = async (name: string, input: unknown) => {
      const r = await call(name, input);
      return r.ok ? "ok" : r.error.code;
    };
    expect(await code("inbox_read", { target: "inbox:stream/main" })).toBe(
      "not_found",
    );
    expect(await code("inbox_read", { target: "inbox:stream/y/1" })).toBe(
      "not_found",
    );
    expect(
      await code("message_post", { target: "inbox:stream/main", text: "x" }),
    ).toBe("denied");
    expect(
      await code("message_post", { target: "inbox:stream/y/1", text: "x" }),
    ).toBe("denied");
    expect(await code("inbox_done", { target: "inbox:stream/main" })).toBe(
      "not_found",
    );
    // Recall is indexed as a turn ends.
    for (const [run, id] of [
      ["x", "x/1"],
      [null, "main"],
    ] as const) {
      await w.at(run).call("message_post", { text: "ok" });
      await w.end(run);
      await pause(20);
      await say(w.inbox, id, "go on");
      await until(() => w.running(run), "again");
    }
    const found = await w
      .at("x")
      .call("context_search", { query: "word only main", scope: "all" });
    expect(found.text).not.toContain("only main has");
    expect((await w.at("x").call("inbox_check", {})).text).not.toContain(
      "main",
    );
    expect(
      await code("tool_call", { name: "secret_find", input: {} }),
    ).not.toBe("ok");
    expect(await code("tool_call", { name: "note_find", input: {} })).toBe(
      "ok",
    );
    // The main one finds it all.
    const all = await w
      .at(null)
      .call("context_search", { query: "word only main", scope: "all" });
    expect(all.text).toContain("only main has");
    // What it is to have of the runtime's own goes to the runtime.
    expect(w.at("x").wants?.tools).toEqual(["Look"]);
    expect(w.at(null).wants?.tools).toBeUndefined();
    // A plugin that was made for one conversation is not in another.
    await expect(w.agent.openRun("y")).rejects.toThrow(/single .*runs/);
    expect(w.agent.activity().runs?.find((r) => r.run === "y")).toMatchObject({
      state: "failed",
      error: expect.stringContaining("single"),
    });
    await w.agent.close();
  });

  test("the main run reads and writes in another's stream: nothing moves there, and that run is told", async () => {
    const w = await world();
    await w.agent.start();
    await say(w.inbox, "main", "go");
    await say(w.inbox, "x/1", "first");
    await until(() => w.running(null) && w.running("x"), "both");
    await w.at("x").call("message_post", { text: "yes" });
    await w.end("x");
    // While x has no turn: something unread for it, seen by the main run.
    const before = await w.inbox.cursor("a", "x/1");
    const read = await w
      .at(null)
      .call("inbox_read", { target: "inbox:stream/x/1" });
    expect(read.text).toContain("first");
    const posted = await w
      .at(null)
      .call("message_post", { target: "inbox:stream/x/1", text: "from main" });
    expect(posted.result.ok).toBe(true);
    // Past its own entry alone, as anyone's who had read all before it.
    expect(await w.inbox.cursor("a", "x/1")).toEqual({
      ...before,
      seen: before.seen + 1,
      told: before.told + 1,
    });
    // The next turn there has it, once: with what was read there, which its session had not had.
    await say(w.inbox, "x/1", "second");
    await until(() => w.running("x"), "x again");
    const sent = w.at("x").sent().at(-1) as string;
    expect(sent).not.toContain(OTHER);
    expect(times(sent, "from main")).toBe(1);
    expect(sent).toContain("second");
    // During its turn it is told at once.
    const more = () =>
      w.at(null).call("message_post", {
        target: "inbox:stream/x/1",
        text: "also this",
      });
    // Held once: it had not read what came since.
    expect((await more()).text).toContain("second");
    await more();
    await until(
      () => w.at("x").driver.steered.some((t) => t.includes("also this")),
      "notice",
    );
    // Its own is no news to it, and neither wakes the other.
    await w.at("x").call("message_post", { text: "from x" });
    await w.end("x");
    await say(w.inbox, "x/1", "third");
    await until(() => w.running("x"), "x a third time");
    expect(w.at("x").sent().at(-1)).not.toContain(
      "from another conversation of yours",
    );
    await w.end("x");
    await w.at(null).call("message_post", { text: "done" });
    await w.end(null);
    await pause(40);
    expect(w.running(null)).toBe(false);
    await w.agent.close();
  });

  test("a run's first turn in a stream: what the agent wrote there before is given once, with the inbox", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    for (const id of ["x/1", "y/1"]) await inbox.saveStream(stream(id));
    const wrote = (id: string, text: string) =>
      inbox.append(id, { author: "a", body: { text } }, { basis: null });
    // In x it had read all before it wrote; in y something is unread still.
    await say(inbox, "x/1", "asked x");
    await inbox.seen("a", "x/1", 1);
    await wrote("x/1", "old in x");
    await say(inbox, "y/1", "asked y");
    await wrote("y/1", "old in y");
    const w = await world({ inbox });
    await w.agent.start();
    await say(inbox, "x/1", "more x");
    await say(inbox, "y/1", "more y");
    await until(() => w.running("x") && w.running("y"), "both");
    for (const run of ["x", "y"]) {
      const { host } = w.at(run);
      const all = [
        ...host.opens.map((o) => JSON.stringify(o)),
        ...w.at(run).sent(),
      ].join("\n");
      expect(all).toContain(`more ${run}`);
      expect(times(all, `old in ${run}`)).toBe(1);
      expect(all).not.toContain(OTHER);
    }
    await w.agent.close();
  });

  test("what the main run writes amid what is unread for a run comes with that, once; in a chat, whose text leaves it out, it is told", async () => {
    for (const chat of [false, true]) {
      const w = await world({
        max: 0,
        spec: () => ({ plugins: [], ...(chat ? { chat: "x/1" } : {}) }),
        wake: { quietMs: 5, maxWaitMs: 20 },
      });
      await w.agent.start();
      await say(w.inbox, "main", "go");
      await until(() => w.running(null), "main");
      await say(w.inbox, "x/1", "first");
      const post = () =>
        w.at(null).call("message_post", {
          target: "inbox:stream/x/1",
          text: "from main",
        });
      await post();
      expect((await post()).result.ok).toBe(true);
      const { inbox } = w;
      await w.agent.close();
      const again = await world({
        inbox,
        spec: () => ({ plugins: [], ...(chat ? { chat: "x/1" } : {}) }),
      });
      await again.agent.start();
      await until(() => again.running("x"), "x");
      const sent = again.at("x").sent().join("\n");
      expect(sent).toContain("first");
      expect(times(sent, "from main")).toBe(1);
      expect(sent.includes(OTHER)).toBe(chat);
      await again.agent.close();
    }
  });

  test("what the main run wrote between two turns of a run is given once: told as such to a session that had what was read there, else with that", async () => {
    for (const closes of [false, true]) {
      const w = await world(closes ? { idleMs: 20 } : {});
      const ended = async () => {
        await w.at("x").call("message_post", { text: "yes" });
        const n = w.life().length;
        await w.end("x");
        if (closes)
          await until(() => w.life().slice(n).includes("x:closed"), "closed");
      };
      await w.agent.start();
      for (const text of ["first", "second"]) {
        await say(w.inbox, "x/1", text);
        await until(() => w.running("x"), "x");
        await ended();
      }
      await say(w.inbox, "main", "go");
      await until(() => w.running(null), "main");
      await w.at(null).call("message_post", {
        target: "inbox:stream/x/1",
        text: "from main",
      });
      await say(w.inbox, "x/1", "third");
      await until(() => w.running("x"), "x again");
      const sent = w.at("x").sent().at(-1) as string;
      expect(w.at("x").host.resumes).toHaveLength(closes ? 1 : 0);
      expect(sent).toContain("third");
      expect(times(sent, "from main")).toBe(1);
      expect(sent.includes(OTHER)).toBe(!closes);
      await w.agent.close();
    }
  });

  test("the main run's post into a stream with something newer than it read is held, and stays unread", async () => {
    const w = await world({ max: 0 });
    await w.agent.start();
    await say(w.inbox, "main", "go");
    await until(() => w.running(null), "main");
    await say(w.inbox, "x/1", "not read by anyone");
    const post = () =>
      w
        .at(null)
        .call("message_post", { target: "inbox:stream/x/1", text: "late" });
    const held = await post();
    expect(held.text).toContain("not read by anyone");
    expect(await texts(w.inbox, "x/1")).toEqual(["not read by anyone"]);
    expect((await w.inbox.list("a")).find((i) => i.stream === "x/1")).toEqual(
      expect.objectContaining({ unread: 1 }),
    );
    // It has read that now.
    expect((await post()).result.ok).toBe(true);
    expect(await texts(w.inbox, "x/1")).toHaveLength(2);
    await w.agent.close();
  });

  test("closed when idle, and opened again with its session; what comes as it closes is not lost", async () => {
    const w = await world({ idleMs: 30 });
    await w.agent.start();
    await say(w.inbox, "x/1", "one");
    await until(() => w.running("x"), "turn");
    await pause(60);
    // A turn is no idleness.
    expect(w.running("x")).toBe(true);
    await w.at("x").call("message_post", { text: "ok" });
    const first = w.at("x");
    await w.end("x");
    let sent: Promise<unknown> | undefined;
    w.agent.on((e) => {
      if (e.kind === "run" && e.event.kind === "closing")
        sent ??= say(w.inbox, "x/1", "two");
    });
    await until(() => first.closed, "closed");
    await sent;
    await until(() => w.running("x"), "open again");
    expect(w.at("x")).not.toBe(first);
    expect(w.at("x").host.resumes).toHaveLength(1);
    expect(w.at("x").host.opens).toHaveLength(0);
    expect(w.at("x").sent()[0]).toContain("two");
    expect(w.life()).toEqual([
      "x:opening",
      "x:open",
      "x:closing",
      "x:closed",
      "x:opening",
      "x:open",
    ]);
    await w.agent.close();
  });

  test("what a run let be does not open it again and again", async () => {
    const w = await world({
      idleMs: 20,
      wake: { ...fast.wake, loopStrikes: 1 },
      turnPolicies: [],
      // Its inbox is not in its context, so nothing it is given is read.
    });
    await w.agent.start();
    await w.agent.openRun("x");
    await until(() => w.life().includes("x:closed"), "closed");
    await pause(80);
    expect(w.life().filter((l) => l === "x:open")).toHaveLength(1);
    await w.agent.close();
  });

  test("no more than `max` open: an idle one goes, without one the new one waits", async () => {
    const w = await world({
      max: 1,
      streams: ["main", "x/1", "y/1", "z/1"],
    });
    await w.agent.start();
    await say(w.inbox, "x/1", "one");
    await until(() => w.running("x"), "x");
    await say(w.inbox, "y/1", "two");
    await until(() => w.life().includes("y:waiting"), "y waits");
    await pause(30);
    expect(w.agent.runs().map((r) => r.id)).toEqual([null, "x"]);
    expect(
      (await w.inbox.list("a")).find((i) => i.stream === "y/1")?.unread,
    ).toBe(1);
    // The main one never waits.
    await say(w.inbox, "main", "hi");
    await until(() => w.running(null), "main");
    await w.at("x").call("message_post", { text: "done" });
    await w.end("x");
    await until(() => w.running("y"), "y in its place");
    expect(w.agent.runs().map((r) => r.id)).toEqual([null, "y"]);
    // An idle one goes at once, whatever `idleMs`.
    await w.at("y").call("message_post", { text: "done" });
    await w.end("y");
    await say(w.inbox, "z/1", "three");
    await until(() => w.running("z"), "z");
    await w.agent.close();
  });

  test("a restart: the turns under way go on in each run", async () => {
    const store = memoryKv();
    const inbox = createInbox({ store: createMemoryStore() });
    const w = await world({ store, inbox });
    await w.agent.start();
    await say(inbox, "main", "for main");
    await say(inbox, "x/1", "for x");
    await until(() => w.running(null) && w.running("x"), "both");
    await w.agent.close();
    const keys = [...store.data.keys()];
    expect(keys).toContain("run/a");
    expect(keys).toContain("runs/a/x");
    expect(keys.some((k) => k.startsWith("ctx/agent:a%2Frun%2Fx/"))).toBe(true);
    const again = await world({ store, inbox });
    await again.agent.start();
    await until(() => again.running(null) && again.running("x"), "both again");
    const recovered = again.events.flatMap((e) =>
      e.kind === "recovered"
        ? [`main ${e.action}`]
        : e.kind === "run" && e.event.kind === "recovered"
          ? [`${e.run} ${e.event.action}`]
          : [],
    );
    expect(recovered.sort()).toEqual(["main resend", "x resend"]);
    expect(again.at("x").sent()[0]).toContain("for x");
    await again.agent.close();
  });

  test("turned on for an agent with a turn under way: what is another run's now is done there", async () => {
    const store = memoryKv();
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(stream("x/1"));
    const runtime = scriptedAdapter();
    const one = await createAgent({ id: "a", inbox, runtime, store, ...fast });
    await one.start();
    await say(inbox, "x/1", "for x");
    await until(() => one.run.current()?.state === "active", "turn");
    await one.close();
    const w = await world({ store, inbox });
    await w.agent.start();
    await until(() => w.running("x"), "x");
    expect(w.at("x").sent()[0]).toContain("for x");
    await pause(30);
    expect(w.running(null)).toBe(false);
    expect(w.at(null).sent()).toEqual([]);
    await w.agent.close();
  });

  test("`of` that fails wakes nobody and says so; a run the host does not know is tried when something new comes", async () => {
    let known = false;
    let fails = true;
    const w = await world({
      runs: {
        of: (st) => {
          if (st.id === "y/1" && fails) throw new Error("no idea");
          return runOf(st);
        },
        spec: () => (known ? { plugins: [] } : null),
      },
    });
    await w.agent.start();
    await say(w.inbox, "y/1", "lost");
    await say(w.inbox, "x/1", "early");
    await until(() => w.life().includes("x:failed"), "failed");
    await pause(30);
    expect(w.running(null)).toBe(false);
    expect(
      w.events.filter((e) => e.kind === "error" && e.error.includes("no idea")),
    ).toHaveLength(1);
    expect(w.agent.activity().runs).toEqual([
      expect.objectContaining({ run: "x", state: "failed" }),
    ]);
    expect(w.agent.activity().runs?.[0]?.retryAt).toBeUndefined();
    known = true;
    await say(w.inbox, "x/1", "later");
    await until(() => w.running("x"), "x");
    expect(w.at("x").sent()[0]).toContain("early");
    fails = false;
    await w.agent.runsChanged();
    await until(() => w.running("y"), "y");
    await w.agent.close();
  });

  test("one that cannot be opened is tried again, the others go on", async () => {
    let bad = true;
    const runtime = scriptedAdapter();
    const attach = runtime.attach.bind(runtime);
    runtime.attach = (c, ...rest) => {
      if (bad && c.endsWith("/x")) throw new Error("no runtime");
      return attach(c, ...rest);
    };
    const w = await world({ runtime });
    await w.agent.start();
    await say(w.inbox, "x/1", "one");
    await say(w.inbox, "y/1", "two");
    await until(
      () => w.running("y") && w.life().includes("x:failed"),
      "y, and x failed",
    );
    const state = w.agent.activity().runs?.find((r) => r.run === "x");
    expect(state).toMatchObject({ state: "failed", error: "no runtime" });
    expect(state?.retryAt).toBeGreaterThan(Date.now());
    bad = false;
    const x = await w.agent.openRun("x");
    expect(x.id).toBe("x");
    await until(() => w.running("x"), "x");
    await w.agent.close();
  });

  test("a spec that changed: a tool taken away is refused in the running turn, and the run opens anew after it", async () => {
    const tools = ["one", "two"].map((name) =>
      defineTool({
        name,
        description: name,
        input: s.object({}),
        effect: "read",
        run: () => ok({}, name),
      }),
    );
    let has = ["one", "two"];
    const w = await world({
      plugins: [{ name: "p", runs: true, setup: () => ({ tools }) }],
      spec: () => ({
        plugins: has.includes("one") ? ["p"] : [],
      }),
    });
    await w.agent.start();
    await say(w.inbox, "x/1", "go");
    await until(() => w.running("x"), "x");
    // The same as data is no change.
    await w.agent.runsChanged();
    expect((await w.at("x").call("two", {})).result.ok).toBe(true);
    has = [];
    await w.agent.runsChanged();
    expect(w.running("x")).toBe(true);
    const r = (await w.at("x").call("two", {})).result;
    expect(r.ok ? "ok" : r.error.code).toBe("denied");
    expect(
      (await w.at("x").call("message_post", { text: "hm" })).result.ok,
    ).toBe(true);
    const before = w.at("x");
    await w.end("x");
    await until(
      () => before.closed && w.agent.runs().some((r) => r.id === "x"),
      "opened anew",
    );
    expect(namesOf(w.at("x"))).not.toContain("two");
    await w.agent.close();
  });

  test("a spec that changed while it works without a turn: the work ends as it would, then the run opens anew", async () => {
    let end: () => void = () => undefined;
    let cut = false;
    let done = 0;
    let release: () => void = () => undefined;
    const slow = defineTool({
      name: "slow",
      description: "slow",
      input: s.object({}),
      effect: "read",
      run: async (_, c: { signal: AbortSignal }) => {
        await new Promise<void>((r) => {
          release = r;
        });
        return ok({ cut: c.signal.aborted }, `cut ${c.signal.aborted}`);
      },
    });
    const works: AgentPlugin = {
      name: "works",
      runs: true,
      setup: () => ({
        tools: [slow],
        run(r) {
          if (r.id === "x" && done === 0)
            r.background("tidy", async (signal) => {
              await new Promise<void>((go) => {
                end = go;
                signal.addEventListener("abort", () => {
                  cut = true;
                  go();
                });
              });
              done++;
            });
          return null;
        },
      }),
    };
    let allowTool = () => true;
    const w = await world({
      plugins: [works],
      spec: () => ({ plugins: ["works"], allowTool }),
    });
    const change = () => {
      allowTool = () => true;
      return w.agent.runsChanged();
    };
    const closings = () => w.life().filter((l) => l === "x:closing").length;
    const opens = () => w.life().filter((l) => l === "x:open").length;
    await w.agent.start();
    await w.agent.openRun("x");
    const run = () => w.agent.runs().find((r) => r.id === "x")?.run;
    // Its idle work.
    await until(() => !!run()?.activity().background, "background");
    await change();
    await pause(30);
    expect([closings(), cut]).toEqual([0, false]);
    end();
    await until(() => opens() === 2, "opened anew");
    expect([done, cut]).toEqual([1, false]);
    // The runtime's own, left behind by a turn that ends after the change.
    await say(w.inbox, "x/1", "go");
    await until(() => w.running("x"), "x");
    await w.at("x").call("message_post", { text: "ok" });
    w.at("x").driver.emit({ kind: "task_started", taskId: "t" });
    await change();
    await w.end("x");
    await pause(30);
    expect(closings()).toBe(1);
    w.at("x").driver.emit({
      kind: "task_ended",
      taskId: "t",
      status: "completed",
    });
    // The one that opens after it is told of that.
    await until(() => opens() === 3 && w.running("x"), "opened anew again");
    expect(w.at("x").sent().join()).toContain("- t: completed");
    release();
    await w.agent.close();
  });

  /** A run with tool `one`, then `two`, or none at all. */
  async function changing(options: Parameters<typeof world>[0] = {}) {
    const has = { tool: "one" as string | null };
    const tools = ["one", "two"].map((name) =>
      defineTool({
        name,
        description: name,
        input: s.object({}),
        effect: "read",
        run: () => ok({}, name),
      }),
    );
    const w = await world({
      plugins: [{ name: "p", runs: true, setup: () => ({ tools }) }],
      spec: () =>
        has.tool === null
          ? null
          : { plugins: [], tools: tools.filter((t) => t.name === has.tool) },
      ...options,
    });
    await w.agent.start();
    const opens = () => w.life().filter((l) => l === "x:open").length;
    return { ...w, has, opens };
  }

  test("a spec that changed: no turn begins with the old one; what came in and what was due goes to the run that opens", async () => {
    let follow = true;
    const w = await changing({
      turnPolicies: [
        (end) => {
          if (end.turn.reason === "follow_up" || !follow) return null;
          follow = false;
          return { note: "the follow-up", delayMs: 150 };
        },
      ],
    });
    await say(w.inbox, "x/1", "first");
    await until(() => w.running("x"), "x");
    const old = w.at("x");
    w.has.tool = "two";
    await w.agent.runsChanged();
    // What comes meanwhile is not told to the turn, which would go on with it.
    await say(w.inbox, "x/1", "meanwhile");
    await pause(40);
    expect(old.driver.steered).toEqual([]);
    // It is waited for as long as the turn takes, and no longer.
    const opened = w.agent.openRun("x");
    await w.end("x");
    expect(namesOf({ tools: (await opened).tools() })).toContain("two");
    expect(w.opens()).toBe(2);
    expect(old.sent()).toHaveLength(1);
    const now = w.at("x");
    await until(() => w.running("x"), "the follow-up");
    expect(now.sent()[0]).toContain("the follow-up");
    expect(now.sent()[0]).toContain("meanwhile");
    expect(old.sent()).toHaveLength(1);
    await w.agent.close();
  });

  test("a spec that changed while something is held for later: the run opens anew at once", async () => {
    const later = Date.now() + 3_600_000;
    const w = await changing({
      wake: { ...fast.wake, classify: () => "auto", quietHours: () => later },
    });
    await w.agent.openRun("x");
    await say(w.inbox, "x/1", "late");
    const run = () => w.agent.runs().find((r) => r.id === "x")?.run;
    const held = () => (run()?.activity().held.length ?? 0) > 0;
    await until(
      () => held() && (run()?.activity().due ?? 0) > Date.now() + 1_000_000,
      "held",
    );
    w.has.tool = "two";
    await w.agent.runsChanged();
    await until(() => w.opens() === 2, "opened anew");
    await until(held, "held there");
    await w.agent.close();
  });

  test("a run that is gone rejects at once, also while its turn goes on; one that is as it was goes on", async () => {
    const w = await changing();
    await say(w.inbox, "x/1", "first");
    await until(() => w.running("x"), "x");
    w.has.tool = "two";
    await w.agent.runsChanged();
    const waits = w.agent.openRun("x").then(
      () => "opened",
      (e) => String(e),
    );
    w.has.tool = null;
    await w.agent.runsChanged();
    expect(await waits).toContain("there is no run x");
    await expect(w.agent.openRun("x")).rejects.toThrow("there is no run x");
    await expect(w.agent.call("one", {}, { run: "x" })).rejects.toThrow(
      "there is no run x",
    );
    expect(w.running("x")).toBe(true);
    // Back before it closed, with what it opened with.
    w.has.tool = "one";
    await w.agent.runsChanged();
    expect((await w.agent.openRun("x")).id).toBe("x");
    await say(w.inbox, "x/1", "more");
    await until(() => w.at("x").driver.steered.length === 1, "told again");
    await w.end("x");
    await pause(30);
    expect(w.opens()).toBe(1);
    expect(w.life()).not.toContain("x:closing");
    // Gone for good, its turn ends and it closes.
    await say(w.inbox, "x/1", "last");
    await until(() => w.running("x"), "x once more");
    w.has.tool = null;
    await w.agent.runsChanged();
    await w.end("x");
    await until(() => w.life().includes("x:closed"), "closed");
    expect(w.opens()).toBe(1);
    await w.agent.close();
  });

  test("work beside turns keeps a run that is to close, but not for long once something waits for it", async () => {
    let waiting = false;
    const life: string[] = [];
    const opened = (): OpenedRun => ({
      conversation: "c",
      unlimited: false,
      activity: () => ({
        turn: null,
        next: null,
        held: [],
        approvals: [],
        tasks: [{ taskId: "t", startedAt: 0 }],
        background: null,
        calls: [],
      }),
      busy: () => false,
      poke: () => undefined,
      pause: () => undefined,
      asked: async () => "changed",
      close: async () => undefined,
    });
    const runs = keepRuns({
      max: 1,
      idleMs: 10_000,
      retryMs: 5,
      retryMaxMs: 5,
      workMs: 60,
      sweepMs: 0,
      now: Date.now,
      wanted: async () => (waiting ? [{ run: "x", stream: "s", seq: 1 }] : []),
      open: async () => opened(),
      tell: (_, e) => life.push(e.kind),
      report: (e) => life.push(String(e)),
    });
    await runs.opened("x");
    await runs.changed();
    await pause(120);
    expect(life).toEqual(["opening", "open"]);
    waiting = true;
    await pause(20);
    expect(life).toEqual(["opening", "open"]);
    await until(() => life.length >= 5, "opened anew");
    expect(life.slice(2, 6)).toEqual(["closing", "closed", "opening", "open"]);
    await runs.close();
  });

  test("without `store`, the records are in the storage given by namespace; with no place for them, it does not start", async () => {
    const spaces = new Map<string, ReturnType<typeof memoryKv>>();
    const kv = (n: string) => {
      const had = spaces.get(n) ?? memoryKv();
      spaces.set(n, had);
      return had;
    };
    const record = memoryRunStore();
    const contexts = new Map<string, ReturnType<typeof memoryContextStore>>();
    const contextStore = (c: string) => {
      const had = contexts.get(c) ?? memoryContextStore();
      contexts.set(c, had);
      return had;
    };
    const inbox = createInbox({ store: createMemoryStore() });
    const given = { inbox, kv, contextStore, runStore: record };
    const one = await world(given);
    await one.agent.start();
    await say(inbox, "x/1", "for x");
    await until(() => one.running("x"), "x");
    await one.agent.close();
    expect([...(spaces.get("a/runs")?.data.keys() ?? [])]).toEqual(["x"]);
    const two = await world(given);
    await two.agent.start();
    await until(() => two.running("x"), "x again");
    expect(
      two.events.flatMap((e) =>
        e.kind === "run" && e.event.kind === "recovered"
          ? [e.event.action]
          : [],
      ),
    ).toEqual(["resend"]);
    await two.agent.forgetRun("x");
    expect(spaces.get("a/runs")?.data.size).toBe(0);
    await two.agent.close();
    await expect(world({ runStore: memoryRunStore() })).rejects.toThrow(
      /give `store`, or `kv`/,
    );
  });

  test("forgotten: its record, context and storage go, its streams stay", async () => {
    const store = memoryKv();
    const w = await world({
      store,
      plugins: [
        {
          name: "p",
          runs: true,
          setup: () => ({
            run: async (r: PluginRun) => {
              await r.kv().put("k", r.id);
              await r.kv("more").put("k", 1);
              return null;
            },
          }),
        },
      ],
      spec: () => ({ plugins: ["p"] }),
    });
    await w.agent.start();
    await say(w.inbox, "x/1", "go");
    await until(() => w.running("x"), "x");
    await w.at("x").call("message_post", { text: "ok" });
    const of = () =>
      [...store.data.keys()].filter(
        (k) => k.includes("runs/") || k.includes("run%2Fx"),
      );
    expect(of().length).toBeGreaterThan(3);
    expect(store.data.has("kv/a/p/k")).toBe(true);
    expect(store.data.has("kv/a/runs/x/p/k")).toBe(true);
    await w.agent.forgetRun("x");
    expect(of()).toEqual([]);
    expect(store.data.has("kv/a/p/k")).toBe(true);
    expect(w.agent.runs()).toHaveLength(1);
    expect(await texts(w.inbox, "x/1")).toEqual(["go", "ok"]);
    await w.agent.close();
  });

  test("forgotten when it was not open since the start: its context goes too, under a name of the host's", async () => {
    const store = memoryKv();
    const inbox = createInbox({ store: createMemoryStore() });
    const spec = () => ({ plugins: [], conversation: "own:x" });
    const one = await world({ store, inbox, spec });
    await one.agent.start();
    await one.agent.openRun("x");
    await say(inbox, "x/1", "go");
    await until(() => one.running("x"), "x");
    await one.agent.close();
    const of = () => [...store.data.keys()].filter((k) => k.includes("own:x"));
    expect(of().length).toBeGreaterThan(0);
    const two = await world({ store, inbox, spec });
    await two.agent.forgetRun("x");
    expect(of()).toEqual([]);
    await two.agent.close();
  });

  test("a runtime that cannot be limited: the run opens, and shows it; the wish goes with each opening", async () => {
    const runtime = scriptedAdapter();
    runtime.carries = { mcp: true, deny: true };
    const wants: unknown[] = [];
    runtime.onAttach = (c, x) => {
      if (c.includes("/run/")) wants.push(x.wants?.tools);
    };
    const w = await world({ runtime, idleMs: 20 });
    await w.agent.start();
    await say(w.inbox, "x/1", "go");
    await until(() => w.running("x"), "x");
    expect(w.agent.activity().runs?.[0]?.runtimeTools).toBe("unlimited");
    expect(
      w.events.find((e) => e.kind === "run" && e.event.kind === "open"),
    ).toMatchObject({ event: { runtimeTools: "unlimited" } });
    await w.at("x").call("message_post", { text: "ok" });
    await w.end("x");
    await until(() => w.life().includes("x:closed"), "closed");
    await say(w.inbox, "x/1", "again");
    await until(() => w.running("x"), "x again");
    expect(w.at("x").host.resumes).toHaveLength(1);
    expect(wants).toEqual(["none", "none"]);
    await w.agent.close();
  });

  test("a plugin: what it keeps for each run, whose turns there are, whose a stream is", async () => {
    const made: (string | null)[] = [];
    const closed: (string | null)[] = [];
    let turns: () => TurnScope[] = () => [];
    const heard = new Set<string>();
    const inner: Stream = { ...stream("of-the-plugin"), kind: "own" };
    const w = await world({
      plugins: [
        {
          name: "p",
          runs: true,
          setup: (ctx) => {
            turns = ctx.turns;
            return {
              runOf: (st) => (st.kind === "own" ? "y" : undefined),
              observe: { run: (e, run) => heard.add(`${run}:${e.kind}`) },
              run: (r) => {
                made.push(r.id);
                r.signal.addEventListener("abort", () => closed.push(r.id));
                return {
                  tools: [
                    defineTool({
                      name: "whose",
                      description: "x",
                      input: s.object({}),
                      effect: "read",
                      run: (_i, c) =>
                        ok(
                          {},
                          `${r.id} ${(c.scope as TurnScope).run} ${r.turn()?.run}`,
                        ),
                    }),
                  ],
                };
              },
            };
          },
        },
        {
          name: "q",
          setup: () => ({
            observe: { run: (_e, run) => heard.add(`q:${run}`) },
          }),
        },
      ],
      spec: () => ({ plugins: ["p"] }),
    });
    await w.inbox.saveStream(inner);
    await w.agent.start();
    await say(w.inbox, "of-the-plugin", "for y");
    await say(w.inbox, "main", "for main");
    await until(() => w.running("y") && w.running(null), "both");
    expect(made).toEqual([null, "y"]);
    expect((await w.at("y").call("whose", {})).text).toContain("y y y");
    expect((await w.at(null).call("whose", {})).text).toContain(
      "null undefined undefined",
    );
    expect(turns().map((t) => t.run ?? null)).toEqual([null, "y"]);
    expect(heard).toContain("y:turn_started");
    expect(heard).toContain("null:turn_started");
    expect(heard).toContain("q:null");
    expect(heard).not.toContain("q:y");
    await w.agent.close();
    expect(closed.sort()).toEqual(["y", null].sort());
  });

  test("mount points are asked for by run", async () => {
    const w = await world({
      mounts: {
        plugins: ["host"],
        points: (run) =>
          ["m1", "m2"].map((id) => ({
            id,
            open: true,
            plugins: run === "x" && id === "m2" ? [] : ["host"],
          })),
      },
      tools: [
        defineTool({
          name: "where",
          description: "x",
          input: s.object({}),
          effect: "read",
          run: (_i, c) => ok({}, `at ${(c.scope as TurnScope).mount}`),
        }),
      ],
      spec: () => ({ plugins: ["host"] }),
    });
    await w.agent.start();
    await say(w.inbox, "x/1", "go");
    await say(w.inbox, "main", "go");
    await until(() => w.running("x") && w.running(null), "both");
    expect((await w.at(null).call("where", { mount: "m2" })).text).toContain(
      "at m2",
    );
    // The only one it has, so it need not say which.
    expect((await w.at("x").call("where", {})).text).toContain("at m1");
    const r = (await w.at("x").call("where", { mount: "m2" })).result;
    expect(r.ok ? "ok" : r.error.code).toBe("invalid_input");
    await w.agent.close();
  });

  test("without `runs`: no other run, and nothing says there could be", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(stream("x/1"));
    const agent = await createAgent({
      id: "a",
      inbox,
      runtime: scriptedAdapter(),
      ...fast,
    });
    expect(agent.activity()).not.toHaveProperty("runs");
    expect(agent.runs().map((r) => r.id)).toEqual([null]);
    await expect(agent.openRun("x")).rejects.toThrow("no other runs");
    await agent.close();
  });

  test("telemetry says whose a turn was", async () => {
    const sink = memorySink();
    const telemetry = createTelemetry({ sinks: [sink] });
    const w = await world({ telemetry });
    await w.agent.start();
    for (const [run, id] of [
      ["x", "x/1"],
      [null, "main"],
    ] as const) {
      await say(w.inbox, id, "go");
      await until(() => w.running(run), "turn");
      await w.at(run).call("message_post", { text: "ok" });
      await w.end(run);
    }
    await w.agent.close();
    await telemetry.flush();
    const turns = (await sink.traces()).filter((t) => t.type === "turn");
    const roots = await Promise.all(
      turns.map(async (t) => (await sink.tree(t.trace)).roots[0]),
    );
    expect(
      roots.map((r) => [r?.attrs?.conversation, r?.attrs?.run]).sort(),
    ).toEqual([
      ["agent:a", undefined],
      ["agent:a/run/x", "x"],
    ]);
  });
});
