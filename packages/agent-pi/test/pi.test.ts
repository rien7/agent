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
import {
  type DriverEvent,
  resendOverflow,
  type TurnEnd,
} from "@rien7/agent-run";
import { driverContract } from "@rien7/agent-run/testkit";
import { defineTool, denyNames, ok, s } from "@rien7/agent-tools";
import {
  LOST_RESULT,
  piAdapter,
  piDriver,
  piHost,
  repairTranscript,
  userMessage,
} from "../src/index.ts";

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

describe("pi driver: a session resumed under the same id", () => {
  test("is another session to follow: its turns are heard, and it is the one steered and aborted", async () => {
    const m = fauxModel();
    const host = piHost({ options: m.session, tools: () => [] });
    const sink = {
      record: () => {},
      compacted: () => {},
      started: () => {},
      withdrawn: () => {},
    };
    const opening = (text: string) =>
      ({ kind: "option", mode: "replace", text }) as const;
    const id = await host.open({
      conversation: "c",
      opening: opening("FIRST"),
      owns: {},
      sink,
    });
    const driver = piDriver({
      conversation: "c",
      live: host.live,
      engine: { session: async () => id, recycle: async () => undefined },
    });
    const ends: string[] = [];
    driver.events((e) => {
      if (e.kind === "turn_ended") ends.push(e.outcome);
    });
    const send = async (text: string) => {
      await driver.bind();
      await host.send({
        conversation: "c",
        session: id,
        messageId: text,
        text,
      });
      await driver.bind();
    };
    await send("hi");
    await until(() => ends.length === 1, "first turn");
    await host.live(id)?.agent.waitForIdle();
    await host.resume?.({
      conversation: "c",
      session: id,
      opening: opening("SECOND"),
      owns: {},
      sink,
    });
    await send("again");
    await until(() => ends.length === 2, "turn after the resume");
    await host.live(id)?.agent.waitForIdle();
    await send("wait");
    expect(await driver.steer("more")).toBe(true);
    await driver.abort();
    await until(() => ends.length === 3, "abort");
    expect(ends).toEqual(["completed", "completed", "aborted"]);
    await host.close(id);
  });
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

  test("usage counts from when this host took the session up, not what an earlier process used; a failing store is told and the run goes on; a second send while one starts is refused; image types come from the extension", async () => {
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
      const calls: number[] = [];
      let output = false;
      const ended = new Promise<void>((r) =>
        host.live(id)?.events((e) => {
          if (e.kind === "usage") {
            totals.push(e.tokens.input + e.tokens.output);
            // What pi prices goes along; the faux model costs nothing.
            expect(e.tokens.cost).toBe(0);
          }
          if (e.kind === "model" && e.tokens)
            calls.push(e.tokens.input + e.tokens.output);
          if (e.kind === "activity" && e.output) output = true;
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
      expect(output).toBe(true);
      return { total: totals.at(-1) ?? 0, call: calls.at(-1) ?? 0 };
    };
    const one = piHost({ options: m.session, tools: () => [], store });
    const id = await one.open({ conversation: "c", opening, owns: {}, sink });
    const first = await turn(one, id);
    expect(first.total).toBeGreaterThan(0);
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
    expect(second.total).toBe(second.call);
    // A refresh by the same host goes on counting.
    await two.resume?.({
      conversation: "c",
      session: id,
      opening,
      owns: {},
      sink,
    });
    const third = await turn(two, id);
    expect(third.total).toBe(second.total + third.call);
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

  test("a call that failed or was aborted leaves the context's size as it was", async () => {
    const m = fauxModel([
      fauxAssistantMessage("a first answer of some length"),
      fauxAssistantMessage("", { stopReason: "error", errorMessage: "503" }),
      fauxAssistantMessage("", { stopReason: "aborted" }),
      fauxAssistantMessage("an answer again"),
    ]);
    // A call that fails reports no usage, whatever the faux model counts.
    const options = () => {
      const { model, streamFn } = m.session();
      const zeroed: typeof streamFn = (...args) => {
        const stream = streamFn(...args);
        const push = stream.push.bind(stream);
        stream.push = (e) => {
          if (e.type === "error")
            Object.assign(e.error.usage, {
              input: 0,
              output: 0,
              cacheRead: 0,
              cacheWrite: 0,
            });
          push(e);
        };
        return stream;
      };
      return { model, streamFn: zeroed };
    };
    const host = piHost({ options, tools: () => [] });
    const id = await host.open({
      conversation: "c",
      opening: { kind: "option", mode: "replace", text: "SYS" },
      owns: {},
      sink: {
        record: () => {},
        compacted: () => {},
        started: () => {},
        withdrawn: () => {},
      },
    });
    const session = host.live(id);
    const turn = async (n: number) => {
      await host.send({
        conversation: "c",
        session: id,
        messageId: String(n),
        text: `message ${n}`,
      });
      const outcome = await new Promise<string>((r) => {
        session?.events((e) => {
          if (e.kind === "turn_ended") r(e.outcome);
        });
      });
      await session?.agent.waitForIdle();
      return [outcome, host.observed(id).tokens] as const;
    };
    const [first, size] = await turn(1);
    expect(first).toBe("completed");
    expect(size).toBeGreaterThan(0);
    expect(await turn(2)).toEqual(["failed", size]);
    expect(await turn(3)).toEqual(["aborted", size]);
    const [, grown] = await turn(4);
    expect(grown).toBeGreaterThan(size ?? 0);
    await host.close(id);
  });

  test("a session whose context nears the window, or was refused as too large, is recycled at the idle point", async () => {
    const long = "word ".repeat(700);
    for (const [answer, end] of [
      [fauxAssistantMessage(long), { outcome: "completed" }],
      [
        fauxAssistantMessage("", {
          stopReason: "error",
          errorMessage: "prompt is too long: 1200 tokens > 1000 maximum",
        }),
        { outcome: "failed", failure: "input_too_large" },
      ],
      // Any other failure says nothing of the size.
      [
        fauxAssistantMessage("", {
          stopReason: "error",
          errorMessage: "503 upstream",
        }),
        { outcome: "failed" },
      ],
    ] as const) {
      const faux = createFauxCore({
        models: [{ id: "faux", contextWindow: 1_000 }],
      });
      faux.setResponses([answer, fauxAssistantMessage("ok")]);
      const host = piHost({
        options: () => ({
          model: faux.getModel(),
          streamFn: faux.streamSimple,
        }),
        tools: () => [],
      });
      const engine = createContext({
        host,
        store: memoryContextStore(),
        sources: [],
      });
      const turn = async (id: string) => {
        await engine.send("c", { id, text: "hi" });
        const session = (await engine.session("c")) ?? "";
        const ended = await new Promise<DriverEvent>((r) => {
          host.live(session)?.events((e) => {
            if (e.kind === "turn_ended") r(e);
          });
        });
        return { session, ended };
      };
      const one = await turn("1");
      expect(one.ended).toMatchObject(end);
      if (!("failure" in end)) expect(one.ended).not.toHaveProperty("failure");
      const { decision } = await engine.idle("c", {
        kind: "turn_end",
        queued: false,
      });
      const recycled = end.outcome === "completed" || "failure" in end;
      expect(decision).toEqual(
        recycled
          ? { action: "recycle", reason: "window", warm: true }
          : { action: "none" },
      );
      // What comes next goes to a session it fits in.
      const two = await turn("2");
      expect(two.ended).toMatchObject({ outcome: "completed" });
      expect(two.session !== one.session).toBe(recycled);
      await host.close(two.session);
    }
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

describe("a turn that outgrew the window", () => {
  const tooLong = fauxAssistantMessage("", {
    stopReason: "error",
    errorMessage: "prompt is too long: 1200 tokens > 1000 maximum",
  });

  test("goes on in a new session that is told what it did; one that did nothing yet fails", async () => {
    for (const worked of [true, false]) {
      const faux = createFauxCore({
        models: [{ id: "faux", contextWindow: 100_000 }],
      });
      const seen: string[] = [];
      const pay = fauxAssistantMessage(fauxToolCall("pay", { to: "x" }), {
        stopReason: "toolUse",
      });
      const answer: FauxResponseStep = (context) => {
        seen.push(JSON.stringify(context));
        return seen.length === 1 ? pay : fauxAssistantMessage("ok");
      };
      faux.setResponses(
        worked ? [pay, tooLong, answer, answer] : [tooLong, answer],
      );
      const inbox = createInbox({ store: createMemoryStore() });
      await inbox.saveStream(CHAT);
      const paid: string[] = [];
      const agent = await createAgent({
        id: "a",
        inbox,
        store: memoryKv(),
        runtime: piAdapter({
          session: () => ({
            model: faux.getModel(),
            streamFn: faux.streamSimple,
          }),
        }),
        chat: "chat",
        tools: [
          defineTool({
            name: "pay",
            description: "Pays.",
            input: s.object({ to: s.string() }),
            effect: "write",
            run: ({ to }) => {
              paid.push(to);
              return ok({ to }, `paid ${to}`);
            },
          }),
        ],
        turnPolicies: [resendOverflow()],
        ...fast,
      });
      const ends: TurnEnd[] = [];
      agent.run.on((e) => {
        if (e.kind === "turn_ended") ends.push(e.end);
      });
      await agent.start();
      await inbox.append(
        "chat",
        { author: "p", body: { text: "pay it" } },
        { basis: null },
      );
      await until(() => ends.length === (worked ? 2 : 1), "ended");
      expect(ends[0]).toMatchObject({
        outcome: "failed",
        failure: "input_too_large",
      });
      if (worked) {
        expect(ends[1]).toMatchObject({
          outcome: "completed",
          turn: { id: ends[0]?.turn.id, renewed: 1 },
        });
        // Its first call sees the list and the message, not the old transcript.
        expect(seen[0]).toMatch(/✓ [\d:]+ pay/);
        expect(seen[0]).toContain("pay it");
        expect(seen[0]).not.toContain('"toolCall"');
        // It asked for the same again: the receipt answered.
        expect(seen[1]).toContain("already ran in this turn");
        expect(paid).toEqual(["x"]);
      } else {
        expect(ends[0]?.reason).toContain("not sent again");
        expect(seen).toEqual([]);
      }
      await agent.close();
    }
  });
});

describe("repairTranscript", () => {
  const user = (text: string) => ({
    role: "user" as const,
    content: text,
    timestamp: 1,
  });
  const calls = (
    ids: string[],
    stopReason: "toolUse" | "aborted" | "error" = "toolUse",
  ) => ({
    ...fauxAssistantMessage(
      ids.map((id) => ({ ...fauxToolCall("act", {}), id })),
      { stopReason },
    ),
    timestamp: 2,
  });
  const result = (toolCallId: string) => ({
    role: "toolResult" as const,
    toolCallId,
    toolName: "act",
    content: [{ type: "text" as const, text: "did it" }],
    isError: false,
    timestamp: 3,
  });
  const system = { role: "system" as const, content: "", timestamp: 4 };
  const shape = (messages: readonly unknown[]) =>
    messages.map((m) => {
      const x = m as { role: string; toolCallId?: string; isError?: boolean };
      return x.toolCallId
        ? `${x.isError ? "lost" : "result"}:${x.toolCallId}`
        : x.role;
    });

  test("a call without a result gets one that says the outcome is unknown, beside the results there are", () => {
    const r = repairTranscript([
      user("go"),
      calls(["a", "b"]),
      result("a"),
      system,
      user("and?"),
      calls(["c"]),
    ]);
    expect(shape(r.messages)).toEqual([
      "user",
      "assistant",
      "result:a",
      "lost:b",
      "system",
      "user",
      "assistant",
      "lost:c",
    ]);
    expect(r.answered.map((x) => x.callId)).toEqual(["b", "c"]);
    expect(r.dropped).toEqual([]);
    expect(r.messages[3]).toMatchObject({
      toolName: "act",
      isError: true,
      timestamp: 2,
      content: [{ type: "text", text: LOST_RESULT }],
    });
    // Repaired, it is valid.
    const again = repairTranscript(r.messages);
    expect(again).toEqual({ messages: r.messages, answered: [], dropped: [] });
  });

  test("a result without its call, or a second one, is dropped", () => {
    const r = repairTranscript([
      result("x"),
      user("go"),
      calls(["a"]),
      result("a"),
      result("a"),
      user("and?"),
      result("a"),
    ]);
    expect(shape(r.messages)).toEqual([
      "user",
      "assistant",
      "result:a",
      "user",
    ]);
    expect(r.dropped.map((x) => x.callId)).toEqual(["x", "a", "a"]);
  });

  test("the calls of an answer that failed or was aborted never ran: they get no result", () => {
    for (const stop of ["aborted", "error"] as const) {
      const messages = [user("go"), calls(["a"], stop), user("again")];
      expect(repairTranscript(messages)).toEqual({
        messages,
        answered: [],
        dropped: [],
      });
    }
  });

  test("a session cut off within a tool call resumes repaired: the tool is not run again, the host is told, the repair is saved", async () => {
    let seen: readonly unknown[] = [];
    const m = fauxModel([
      (context) => {
        seen = context.messages;
        return fauxAssistantMessage("ok");
      },
    ]);
    let ran = 0;
    const store = memoryKv();
    await store.put("pi/session/s", {
      conversation: "c",
      messages: [user("go"), calls(["a"])],
    });
    const told: unknown[] = [];
    const host = piHost({
      options: m.session,
      tools: () => [
        {
          name: "act",
          label: "act",
          description: "Acts.",
          parameters: { type: "object", properties: {} },
          execute: async () => {
            ran++;
            return { content: [], details: undefined };
          },
        },
      ],
      store,
      onError: (e) => told.push(e),
    });
    await host.resume?.({
      conversation: "c",
      session: "s",
      opening: { kind: "option", mode: "replace", text: "SYS" },
      owns: {},
      sink: {
        record: () => {},
        compacted: () => {},
        started: () => {},
        withdrawn: () => {},
      },
    });
    expect(told.map(String)).toEqual([
      expect.stringContaining("calls without a result: act (a)"),
    ]);
    const saved = (await store.get("pi/session/s")) as { messages: unknown[] };
    expect(shape(saved.messages).slice(0, 4)).toEqual([
      "system",
      "user",
      "assistant",
      "lost:a",
    ]);
    const ended = new Promise<string>((r) =>
      host.live("s")?.events((e) => {
        if (e.kind === "turn_ended") r(e.outcome);
      }),
    );
    await host.send({
      conversation: "c",
      session: "s",
      messageId: "1",
      text: "still there?",
    });
    expect(await ended).toBe("completed");
    expect(shape(seen)).toContain("lost:a");
    expect(ran).toBe(0);
    await host.close("s");
  });
});

test("pi: it has no tools of its own, so a run without any is limited", () => {
  const m = fauxModel();
  expect(piAdapter({ session: m.session }).carries).toEqual({
    deny: true,
    tools: true,
  });
});
