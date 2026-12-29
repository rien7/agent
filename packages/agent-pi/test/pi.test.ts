import { describe, expect, test } from "bun:test";
import { mkdtemp, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createFauxCore,
  type FauxResponseStep,
  fauxAssistantMessage,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { createContext, memoryContextStore } from "@rien7/agent-context";
import {
  createInbox,
  createMemoryStore,
  type Stream,
} from "@rien7/agent-inbox";
import { createAgent, memoryKv, prefixKv } from "@rien7/agent-kit";
import { runtimeAdapterContract } from "@rien7/agent-kit/testkit";
import type { DriverEvent } from "@rien7/agent-run";
import { driverContract } from "@rien7/agent-run/testkit";
import { defineTool, denyNames, ok, s } from "@rien7/agent-tools";
import { piAdapter, piDriver, piHost, userMessage } from "../src/index.ts";

const until = async (
  cond: () => boolean | Promise<boolean>,
  what: string,
  ms = 3_000,
) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};
const fast = {
  wake: { quietMs: 5, maxWaitMs: 20 },
  run: { noticeMs: 5, tickMs: 0 },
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

/** The last user text the model was given. */
const lastUser = (context: { messages: readonly unknown[] }): string => {
  const m = [...context.messages]
    .reverse()
    .find((x) => (x as { role?: string }).role === "user") as
    | { content: string | { type: string; text?: string }[] }
    | undefined;
  if (!m) return "";
  return typeof m.content === "string"
    ? m.content
    : m.content.map((c) => c.text ?? "").join("");
};

/** A faux model: "wait" runs until aborted; anything else is answered "ok". */
function fauxModel(steps?: FauxResponseStep[]) {
  const faux = createFauxCore({
    models: [{ id: "faux", contextWindow: 100_000 }],
  });
  const answer: FauxResponseStep = async (context, options) => {
    if (lastUser(context).includes("wait")) {
      await new Promise<void>((r) => {
        if (options?.signal?.aborted) r();
        options?.signal?.addEventListener("abort", () => r());
      });
      return fauxAssistantMessage("", { stopReason: "aborted" });
    }
    return fauxAssistantMessage("ok");
  };
  faux.setResponses(steps ?? Array.from({ length: 20 }, () => answer));
  return {
    faux,
    session: () => ({ model: faux.getModel(), streamFn: faux.streamSimple }),
  };
}

describe("pi driver", () => {
  driverContract(
    (name, fn) => test(name, fn),
    async () => {
      const m = fauxModel();
      const host = piHost({ options: m.session, tools: () => [] });
      const engine = createContext({
        host,
        store: memoryContextStore(),
        sources: [],
      });
      const driver = piDriver({ engine, live: host.live, conversation: "c" });
      return {
        driver,
        send: async (text) => {
          await engine.open("c");
          await driver.bind();
          await engine.send("c", { id: `m${Math.random()}`, text });
        },
        stop: async () => {
          const id = await engine.session("c");
          if (id) await host.close(id);
        },
      };
    },
  );
});

describe("pi adapter contract", () => {
  runtimeAdapterContract(
    (name, fn) => test(name, fn),
    async () => {
      const m = fauxModel();
      const adapter = piAdapter({ session: m.session });
      return {
        adapter,
        async callTool(conversation, name, input) {
          // As pi's model does: the tool the session was given, run by pi.
          const agent = adapter.host.sessionsOf(conversation)[0]?.agent;
          const tool = agent?.state.tools.find((t) => t.name === name);
          if (!tool) throw new Error(`no tool ${name}`);
          const r = await tool.execute("call-1", input as never);
          return {
            text: r.content
              .map((c) => (c.type === "text" ? c.text : ""))
              .join(""),
            isError: r.isError === true,
          };
        },
      };
    },
  );
});

describe("pi host", () => {
  test("the opening is the system prompt; a new one on resume is appended; usage and window are reported", async () => {
    const m = fauxModel();
    const host = piHost({ options: m.session, tools: () => [] });
    const sink = {
      record: () => {},
      compacted: () => {},
      started: () => {},
      withdrawn: () => {},
    };
    const id = await host.open({
      conversation: "c",
      opening: { kind: "option", mode: "replace", text: "FIRST" },
      owns: {},
      sink,
    });
    const s = host.live(id);
    expect(s?.agent.state.systemPrompt).toContain("FIRST");
    const ends: string[] = [];
    s?.events((e) => {
      if (e.kind === "turn_ended") ends.push(e.outcome);
    });
    await host.send({
      conversation: "c",
      session: id,
      messageId: "1",
      text: "hi",
    });
    await until(() => ends.length === 1, "turn");
    expect(host.observed(id)).toMatchObject({ window: 100_000 });
    expect(host.observed(id).tokens).toBeGreaterThan(0);
    await host.resume?.({
      conversation: "c",
      session: id,
      opening: { kind: "option", mode: "replace", text: "SECOND" },
      owns: {},
      sink,
    });
    const roles = host.live(id)?.agent.state.messages.map((x) => x.role);
    expect(roles).toEqual(["system", "user", "assistant", "system"]);
    const prompt = host.live(id)?.agent.state.systemPrompt;
    expect(prompt).toContain("SECOND");
    expect(prompt).not.toContain("FIRST");
    await host.close(id);
  });

  test("a session recorded in the store resumes in another process; a replaced one is forgotten", async () => {
    const m = fauxModel();
    const store = memoryKv();
    const sink = {
      record: () => {},
      compacted: () => {},
      started: () => {},
      withdrawn: () => {},
    };
    const opening = {
      kind: "option" as const,
      mode: "replace" as const,
      text: "SYS",
    };
    const one = piHost({ options: m.session, tools: () => [], store });
    const id = await one.open({ conversation: "c", opening, owns: {}, sink });
    const ended = new Promise<void>((r) =>
      one.live(id)?.events((e) => {
        if (e.kind === "turn_ended") r();
      }),
    );
    await one.send({
      conversation: "c",
      session: id,
      messageId: "1",
      text: "remember",
    });
    await ended;
    await one.close(id);

    const two = piHost({ options: m.session, tools: () => [], store });
    expect(two.holds?.(id)).toBe(false);
    await two.resume?.({
      conversation: "c",
      session: id,
      opening,
      owns: {},
      sink,
    });
    expect(two.holds?.(id)).toBe(true);
    const texts = two
      .live(id)
      ?.agent.state.messages.filter((x) => x.role === "user")
      .map((x) => x.content);
    expect(texts).toEqual(["remember"]);
    const next = await two.open({ conversation: "c", opening, owns: {}, sink });
    await two.close(id);
    expect(await store.get(`pi/session/${id}`)).toBeUndefined();
    expect(await store.get(`pi/session/${next}`)).toBeDefined();
    await two.close(next);
  });

  test("usage totals carry over a resume; a failing store is told and the run goes on; a second send while one starts is refused; image types come from the extension", async () => {
    const m = fauxModel();
    const sink = {
      record: () => {},
      compacted: () => {},
      started: () => {},
      withdrawn: () => {},
    };
    const opening = {
      kind: "option" as const,
      mode: "replace" as const,
      text: "SYS",
    };
    const failures: unknown[] = [];
    let broken = false;
    const kv = memoryKv();
    const store = {
      get: (k: string) => kv.get(k),
      put: async (k: string, v: unknown) => {
        if (broken) throw new Error("disk full");
        await kv.put(k, v);
      },
    };
    const turn = async (host: ReturnType<typeof piHost>, id: string) => {
      const totals: number[] = [];
      const ended = new Promise<void>((r) =>
        host.live(id)?.events((e) => {
          if (e.kind === "usage") totals.push(e.tokens.input + e.tokens.output);
          if (e.kind === "turn_ended") r();
        }),
      );
      await host.send({
        conversation: "c",
        session: id,
        messageId: "x",
        text: "hi",
      });
      await ended;
      return totals.at(-1) ?? 0;
    };
    const one = piHost({ options: m.session, tools: () => [], store });
    const id = await one.open({ conversation: "c", opening, owns: {}, sink });
    const first = await turn(one, id);
    expect(first).toBeGreaterThan(0);
    await one.close(id);

    const two = piHost({
      options: m.session,
      tools: () => [],
      store,
      onError: (e) => failures.push(e),
    });
    await two.resume?.({
      conversation: "c",
      session: id,
      opening,
      owns: {},
      sink,
    });
    broken = true;
    const second = await turn(two, id);
    expect(second).toBeGreaterThan(first);
    expect(failures.length).toBeGreaterThan(0);
    broken = false;

    // The first send is still reading its image when the second comes.
    const sent = two.send({
      conversation: "c",
      session: id,
      messageId: "y",
      text: "look",
      images: [{ path: `${import.meta.dir}/missing.jpg` }],
    });
    await expect(
      two.send({
        conversation: "c",
        session: id,
        messageId: "z",
        text: "again",
      }),
    ).rejects.toThrow("already running");
    await expect(sent).rejects.toThrow();
    await two.close(id);
  });

  test("each model answer is a model event: its own tokens, time, stop and output", async () => {
    const m = fauxModel([
      fauxAssistantMessage([fauxToolCall("nothing", { a: 1 })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage("all done"),
    ]);
    const sink = {
      record: () => {},
      compacted: () => {},
      started: () => {},
      withdrawn: () => {},
    };
    const host = piHost({
      options: m.session,
      tools: () => [],
      store: memoryKv(),
    });
    const id = await host.open({
      conversation: "c",
      opening: { kind: "option", mode: "replace", text: "SYS" },
      owns: {},
      sink,
    });
    const models: DriverEvent[] = [];
    const ended = new Promise<void>((r) =>
      host.live(id)?.events((e) => {
        if (e.kind === "model") models.push(e);
        if (e.kind === "turn_ended") r();
      }),
    );
    await host.send({
      conversation: "c",
      session: id,
      messageId: "x",
      text: "hi",
    });
    await ended;
    expect(models.length).toBe(2);
    expect(models[0]).toMatchObject({
      kind: "model",
      model: "faux",
      stop: "toolUse",
      output: '{"tool":"nothing","arguments":{"a":1}}',
    });
    expect(models[1]).toMatchObject({ stop: "stop", output: "all done" });
    const first = models[0] as Extract<DriverEvent, { kind: "model" }>;
    expect(first.tokens?.output).toBeGreaterThanOrEqual(0);
    expect(first.ms).toBeGreaterThanOrEqual(0);
    expect(first.startedAt).toBeLessThanOrEqual(Date.now());
    await host.close(id);
  });

  test("an image without a media type gets one by its extension", async () => {
    const dir = await mkdtemp(join(tmpdir(), "pi-img-"));
    await writeFile(join(dir, "a.JPG"), "x");
    await writeFile(join(dir, "b.unknown"), "x");
    const msg = await userMessage(
      "see",
      [
        { path: join(dir, "a.JPG") },
        { path: join(dir, "b.unknown") },
        { path: join(dir, "a.JPG"), mediaType: "image/webp" },
      ],
      0,
    );
    const types = (
      msg as { content: { type: string; mimeType?: string }[] }
    ).content
      .filter((c) => c.type === "image")
      .map((c) => c.mimeType);
    expect(types).toEqual(["image/jpeg", "image/png", "image/webp"]);
  });
});

describe("the kit on pi", () => {
  test("the model calls kit tools in-process: the reply is posted, policies apply, MCP servers fail assembly", async () => {
    const faux = createFauxCore({
      models: [{ id: "faux", contextWindow: 100_000 }],
    });
    faux.setResponses([
      fauxAssistantMessage([fauxToolCall("danger", { text: "x" })], {
        stopReason: "toolUse",
      }),
      fauxAssistantMessage(
        [fauxToolCall("message_post", { text: "hello back" })],
        {
          stopReason: "toolUse",
        },
      ),
      fauxAssistantMessage("done"),
    ]);
    const runtime = piAdapter({
      session: () => ({ model: faux.getModel(), streamFn: faux.streamSimple }),
    });
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(CHAT);
    const danger = defineTool({
      name: "danger",
      description: "Does something dangerous.",
      input: s.object({ text: s.string() }),
      effect: "write",
      run: () => ok("ran"),
    });
    const agent = await createAgent({
      id: "a",
      inbox,
      runtime,
      chat: "chat",
      tools: [danger],
      calls: {
        policies: [denyNames([{ match: /^danger$/, reason: "not here" }])],
      },
      turnPolicies: [],
      ...fast,
    });
    await agent.start();
    await inbox.append(
      "chat",
      { author: "p", body: { text: "hi" } },
      { basis: null },
    );
    await until(
      async () =>
        (await inbox.history("chat", { after: 0, limit: 10 })).some(
          (e) => e.author.id === "a",
        ),
      "posted",
    );
    await until(() => agent.run.current() === null, "idle");
    const posted = (await inbox.history("chat", { after: 0, limit: 10 })).find(
      (e) => e.author.id === "a",
    );
    expect(posted?.text).toBe("hello back");
    expect(faux.state.callCount).toBe(3);
    await agent.close();

    await expect(
      createAgent({
        id: "b",
        inbox,
        runtime,
        chat: "chat",
        mcp: [{ name: "fs", command: "fs-mcp" }],
        ...fast,
      }),
    ).rejects.toThrow();
  });

  test("after a restart, the next turn resumes the recorded pi session with its transcript", async () => {
    const faux = createFauxCore({
      models: [{ id: "faux", contextWindow: 100_000 }],
    });
    const seen: string[][] = [];
    const reply: FauxResponseStep = (context) => {
      seen.push(
        context.messages
          .filter((x) => (x as { role?: string }).role === "user")
          .map((x) => lastUser({ messages: [x] })),
      );
      return fauxAssistantMessage("ok");
    };
    faux.setResponses([reply, reply]);
    const store = memoryKv();
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(CHAT);
    const start = async () => {
      const agent = await createAgent({
        id: "a",
        inbox,
        store,
        runtime: piAdapter({
          session: () => ({
            model: faux.getModel(),
            streamFn: faux.streamSimple,
          }),
          store: prefixKv(store, "pi/"),
        }),
        chat: "chat",
        turnPolicies: [],
        ...fast,
      });
      await agent.start();
      return agent;
    };
    const one = await start();
    await inbox.append(
      "chat",
      { author: "p", body: { text: "first" } },
      { basis: null },
    );
    await until(() => seen.length === 1, "first turn");
    await until(() => one.run.current() === null, "idle");
    await one.close();

    const two = await start();
    await inbox.append(
      "chat",
      { author: "p", body: { text: "second" } },
      { basis: null },
    );
    await until(() => seen.length === 2, "second turn");
    // The same transcript: the first turn's message is still its own message, not retold in a new opening.
    expect(seen[1]?.length).toBe(2);
    expect(seen[1]?.[0]).toContain("first");
    expect(seen[1]?.[1]).toContain("second");
    await until(() => two.run.current() === null, "idle");
    await two.close();
  });
});
