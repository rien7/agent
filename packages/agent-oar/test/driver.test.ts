import { describe, expect, test } from "bun:test";
import { scriptedRuntime } from "@botiverse/oar/testing";
import { createContext, memoryContextStore } from "@rien7/agent-context";
import {
  createInbox,
  createMemoryStore,
  inboxSource,
  type Stream,
} from "@rien7/agent-inbox";
import { createRun, type DriverEvent, type RunEvent } from "@rien7/agent-run";
import { driverContract } from "@rien7/agent-run/testkit";
import { oarHost } from "../src/context.ts";
import {
  driverEvent,
  oarDriver,
  subagentEvents,
  subagentTasks,
} from "../src/driver.ts";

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

/** A host's `live` over sessions the test plays: one object per id, as a session is. */
const sessions = <T>(make: (id: string) => T) => {
  const made = new Map<string, T>();
  return (id: string) => {
    if (!made.has(id)) made.set(id, make(id));
    return made.get(id);
  };
};

async function rig(
  turn: Parameters<typeof scriptedRuntime>[0]["turn"],
  sources: Parameters<typeof createContext>[0]["sources"] = [],
) {
  const runtime = scriptedRuntime({ turn });
  const host = oarHost({
    runtime,
    installation: (await runtime.installation?.()) as never,
    declaration: { refusedSessionOptions: {} },
    options: () => ({ cwd: process.cwd() }),
  });
  const engine = createContext({ host, store: memoryContextStore(), sources });
  const driver = oarDriver({ engine, live: host.live, conversation: "c" });
  const stop = async () => {
    const s = await engine.session("c");
    if (s) await host.close(s);
  };
  return { host, engine, driver, stop };
}

const waitOrSay = async (t: {
  input: string;
  signal: AbortSignal;
  say(s: string): void;
}) => {
  if (t.input.includes("wait"))
    await new Promise<void>((r) =>
      t.signal.addEventListener("abort", () => r()),
    );
  else t.say("ok");
};

describe("oar driver", () => {
  driverContract(
    (name, fn) => test(name, fn),
    async () => {
      const r = await rig(waitOrSay);
      return {
        driver: r.driver,
        send: async (text) => {
          await r.engine.open("c");
          await r.driver.bind();
          await r.engine.send("c", { id: `m${Math.random()}`, text });
        },
        stop: r.stop,
      };
    },
  );
});

describe("oar driver: a session resumed under the same id", () => {
  test("is another session to follow: its turns are heard, and it is the one aborted", async () => {
    const r = await rig(waitOrSay);
    const ends: string[] = [];
    r.driver.events((e) => {
      if (e.kind === "turn_ended") ends.push(e.outcome);
    });
    const send = async (text: string) => {
      await r.engine.open("c");
      await r.driver.bind();
      await r.engine.send("c", { id: text, text });
      await r.driver.bind();
    };
    await send("hi");
    await until(() => ends.length === 1, "first turn");
    const id = (await r.engine.session("c")) ?? "";
    const before = r.host.live(id);
    await r.host.resume?.({
      conversation: "c",
      session: id,
      opening: { kind: "option", mode: "append", text: "SECOND" },
      owns: {},
      sink: {
        record: () => {},
        compacted: () => {},
        started: () => {},
        withdrawn: () => {},
      },
    });
    expect(await r.engine.session("c")).toBe(id);
    expect(r.host.live(id)).not.toBe(before);
    await send("again");
    await until(() => ends.length === 2, "turn after the resume");
    await send("wait");
    await r.driver.abort();
    await until(() => ends.length === 3, "abort");
    expect(ends).toEqual(["completed", "completed", "aborted"]);
    await r.stop();
  });
});

describe("oar driver: requests of a session that is left", () => {
  test("those nobody answered are withdrawn, when the session changes and when it is closed", async () => {
    const heard: DriverEvent[] = [];
    let id = "one";
    const sinks = new Map<string, (e: unknown) => void>();
    const driver = oarDriver({
      conversation: "c",
      engine: { session: async () => id, recycle: async () => undefined },
      live: sessions((session) => ({
        id: session,
        events: (l: (e: unknown) => void) => {
          sinks.set(session, l);
          return () => sinks.delete(session);
        },
      })),
    } as unknown as Parameters<typeof oarDriver>[0]);
    driver.events((e) => heard.push(e));
    const say = (kind: string, requestId: string) =>
      sinks.get(id)?.({
        kind,
        requestId,
        type: "approval",
        sessionId: id,
        agentPath: [],
      });
    await driver.bind();
    say("app_request", "q1");
    say("app_request", "q2");
    say("app_answered", "q1");
    // The same session: it still waits.
    await driver.bind();
    const over = () =>
      heard.flatMap((e) =>
        e.kind === "approval_answered" ? [e.requestId] : [],
      );
    expect(over()).toEqual(["q1"]);
    id = "two";
    await driver.bind();
    expect(over()).toEqual(["q1", "q2"]);
    say("app_request", "q3");
    await driver.close();
    expect(over()).toEqual(["q1", "q2", "q3"]);
  });
});

describe("oar driver: background tasks", () => {
  test("stopped where the session can; lost with a session that is left", async () => {
    const heard: DriverEvent[] = [];
    const asked: string[] = [];
    let id = "one";
    const sinks = new Map<string, (e: unknown) => void>();
    const driver = oarDriver({
      conversation: "c",
      engine: { session: async () => id, recycle: async () => undefined },
      live: sessions((session) => ({
        id: session,
        events: (l: (e: unknown) => void) => {
          sinks.set(session, l);
          return () => sinks.delete(session);
        },
        ...(session === "one"
          ? {
              stopTask: async (taskId: string) => {
                asked.push(taskId);
                return { kind: taskId === "t1" ? "accepted" : "rejected" };
              },
            }
          : {}),
      })),
    } as unknown as Parameters<typeof oarDriver>[0]);
    driver.events((e) => heard.push(e));
    const say = (body: Record<string, unknown>) =>
      sinks.get(id)?.({ sessionId: id, agentPath: [], ...body });
    const start = (taskId: string) =>
      say({
        kind: "task_started",
        taskId,
        taskType: "shell",
        background: true,
      });
    const ended = () =>
      heard.flatMap((e) =>
        e.kind === "task_ended" ? [[e.taskId, e.status]] : [],
      );
    expect(driver.stopTask).toBeUndefined();
    await driver.bind();
    for (const t of ["t1", "t2", "t3"]) start(t);
    expect(await driver.stopTask?.("t1")).toBe(true);
    expect(await driver.stopTask?.("t2")).toBe(false);
    expect(asked).toEqual(["t1", "t2"]);
    say({ kind: "task_ended", taskId: "t1", status: "stopped" });
    expect(ended()).toEqual([["t1", "stopped"]]);
    id = "two";
    await driver.bind();
    expect(ended().slice(1)).toEqual([
      ["t2", "lost"],
      ["t3", "lost"],
    ]);
    // This session's runtime cannot stop one.
    expect(driver.stopTask).toBeUndefined();
    // On an exit the run says it of all there are.
    start("t4");
    say({ kind: "exited", code: 1 });
    await driver.close();
    expect(ended()).toHaveLength(3);
  });
});

describe("oar driver: inputs", () => {
  /** A driver on a session the test plays; `answer` holds the runtime's answer to a steer back. */
  async function steering(answer?: Promise<void>) {
    const heard: DriverEvent[] = [];
    const inputs: string[] = [];
    let session = "one";
    const sinks = new Map<string, (e: unknown) => void>();
    const driver = oarDriver({
      conversation: "c",
      steerGraceMs: 30,
      engine: { session: async () => session, recycle: async () => undefined },
      live: sessions((id) => ({
        id,
        events: (l: (e: unknown) => void) => {
          sinks.set(id, l);
          return () => sinks.delete(id);
        },
        records: () => [
          { kind: "request", id: "p", body: { kind: "prompt", inputId: "ip" } },
          { kind: "request", id: "c1", body: { kind: "compact" } },
        ],
        steer: async (_text: string, o: { inputId: string }) => {
          inputs.push(o.inputId);
          await answer;
          return { kind: "accepted", requestId: `r${inputs.length}` };
        },
      })),
    } as unknown as Parameters<typeof oarDriver>[0]);
    driver.events((e) => heard.push(e));
    await driver.bind();
    const say = (body: Record<string, unknown>) =>
      sinks.get(session)?.({ sessionId: session, agentPath: [], ...body });
    const lost = () =>
      heard.flatMap((e) => (e.kind === "steer_dropped" ? [e.id] : []));
    const end = (inputIds?: string[]) =>
      say({
        kind: "turn_ended",
        outcome: { kind: "completed" },
        ...(inputIds ? { inputIds } : {}),
      });
    say({ kind: "turn_started", requestId: "p", input: "go" });
    return {
      driver,
      heard,
      inputs,
      say,
      lost,
      end,
      move: async (to: string) => {
        session = to;
        await driver.bind();
      },
    };
  }
  const grace = () => new Promise((r) => setTimeout(r, 60));

  test("one the runtime dropped is reported, by its input or its request", async () => {
    const r = await steering();
    for (const id of ["a", "b", "c"])
      expect(await r.driver.steer(id, undefined, id)).toBe(true);
    expect(new Set(r.inputs).size).toBe(3);
    r.say({ kind: "input_dropped", inputId: r.inputs[0] });
    r.say({ kind: "input_dropped", requestId: "r2" });
    r.say({ kind: "input_dropped", inputId: "someone else's" });
    expect(r.lost()).toEqual(["a", "b"]);
    // The turn's end names what it covered; the loss is not told again.
    r.end([r.inputs[2] ?? ""]);
    await grace();
    expect(r.lost()).toEqual(["a", "b"]);
  });

  test("dropped before the runtime's answer: it was not taken", async () => {
    let answered = () => {};
    const r = await steering(
      new Promise((x) => {
        answered = x;
      }),
    );
    const took = r.driver.steer("a", undefined, "a");
    await until(() => r.inputs.length === 1, "sent");
    r.say({ kind: "input_dropped", inputId: r.inputs[0] });
    answered();
    expect(await took).toBe(false);
    expect(r.lost()).toEqual([]);
  });

  test("one its turn ended without is lost after a moment, unless the runtime begins a turn that has it", async () => {
    const r = await steering();
    await r.driver.steer("a", undefined, "a");
    r.end(["p"]);
    expect(r.lost()).toEqual([]);
    await grace();
    expect(r.lost()).toEqual(["a"]);

    // Too late for its turn: the runtime's next one is about it.
    r.say({ kind: "turn_started", requestId: "p2", input: "go" });
    await r.driver.steer("b", undefined, "b");
    await r.driver.steer("c", undefined, "c");
    r.end(["p2"]);
    r.say({ kind: "turn_active" });
    await grace();
    expect(r.lost()).toEqual(["a"]);
    // That one has only one of them.
    r.end([r.inputs[1] ?? ""]);
    expect(r.lost()).toEqual(["a", "c"]);
    expect(r.heard.at(-1)?.kind).toBe("turn_ended");
  });

  test("a turn that names no inputs is taken to have covered them", async () => {
    const r = await steering();
    await r.driver.steer("a", undefined, "a");
    r.end();
    await grace();
    await r.move("two");
    expect(r.lost()).toEqual([]);
  });

  test("a prompt the runtime deals with itself completes the turn; another input, or one with a turn, does not", async () => {
    const r = await steering();
    const ends = () => r.heard.filter((e) => e.kind === "turn_ended");
    r.say({ kind: "input_handled", requestId: "other" });
    expect(ends()).toEqual([]);
    r.say({ kind: "input_handled", requestId: "p", inputId: "i" });
    expect(ends()).toEqual([{ kind: "turn_ended", outcome: "completed" }]);
    // Said again, it ends nothing more; a run it started is a turn of its own.
    r.say({ kind: "input_handled", requestId: "p", inputId: "i" });
    expect(ends()).toHaveLength(1);
    r.say({ kind: "turn_active" });
    expect(r.heard.at(-2)?.kind).toBe("runtime_turn");
    r.end();
    expect(ends()).toHaveLength(2);

    // Its run began before it was told of: that run's end is the turn's.
    r.say({ kind: "turn_started", requestId: "p2", input: "go" });
    r.say({ kind: "turn_active" });
    r.say({ kind: "input_handled", requestId: "p2" });
    expect(ends()).toHaveLength(2);
    r.end();
    expect(ends()).toHaveLength(3);

    // A steer it dealt with is not lost, and ends nothing.
    r.say({ kind: "turn_started", requestId: "p3", input: "go" });
    await r.driver.steer("a", undefined, "a");
    r.say({ kind: "input_handled", requestId: "r1", inputId: r.inputs[0] });
    expect(ends()).toHaveLength(3);
    r.end(["p3"]);
    await grace();
    expect(r.lost()).toEqual([]);
  });

  test("a prompt the runtime took and then dropped ends the turn, once", async () => {
    const r = await steering();
    const ends = () => r.heard.filter((e) => e.kind === "turn_ended");
    const drop = (body: Record<string, unknown>) =>
      r.say({ kind: "input_dropped", ...body });
    // Another input's loss, a steer's too, is not the turn's end.
    await r.driver.steer("a", undefined, "a");
    drop({ reason: "runtime_refused", requestId: "r1" });
    drop({ reason: "runtime_refused", requestId: "other", inputId: "io" });
    drop({ reason: "turn_interrupted", inputId: "c1" });
    expect(ends()).toEqual([]);

    drop({
      reason: "runtime_refused",
      requestId: "p",
      inputId: "ip",
      failure: "auth",
      message: "not signed in",
    });
    expect(ends()).toEqual([
      {
        kind: "turn_ended",
        outcome: "failed",
        failure: "auth",
        reason: "not signed in",
      },
    ]);
    // The runtime's own late end of it is not another turn's.
    r.end();
    drop({ reason: "runtime_refused", requestId: "p", inputId: "ip" });
    expect(ends()).toHaveLength(1);

    // Named by its input only; dropped by an abort.
    r.say({ kind: "turn_started", requestId: "p", input: "go" });
    drop({ reason: "turn_interrupted", inputId: "ip" });
    expect(ends().slice(1)).toEqual([
      { kind: "turn_ended", outcome: "aborted" },
    ]);

    // A turn that runs is ended by its own end.
    r.say({ kind: "turn_started", requestId: "p", input: "go" });
    r.say({ kind: "turn_active" });
    drop({ reason: "runtime_refused", requestId: "p", inputId: "ip" });
    expect(ends()).toHaveLength(2);
    r.end();
    expect(ends()).toHaveLength(3);
  });

  test("a prompt the runtime rejected leaves no turn open: a drop said of it later ends nothing", async () => {
    const r = await steering();
    r.say({ kind: "control_rejected", requestId: "p", action: "prompt" });
    r.say({ kind: "input_dropped", reason: "runtime_refused", requestId: "p" });
    r.say({ kind: "turn_active" });
    expect(r.heard.map((e) => e.kind)).not.toContain("turn_ended");
    expect(r.heard.map((e) => e.kind)).toContain("runtime_turn");
  });

  test("those a session is left with, or exits with, are lost", async () => {
    const r = await steering();
    await r.driver.steer("a", undefined, "a");
    await r.move("two");
    expect(r.lost()).toEqual(["a"]);
    await r.driver.steer("b", undefined, "b");
    r.say({ kind: "exited", code: 1 });
    expect(r.lost()).toEqual(["a", "b"]);
    expect(r.heard.at(-1)?.kind).toBe("exited");
  });
});

describe("a run over a scripted runtime", () => {
  test("a message wakes the agent; it reads, posts, and the turn ends without a reminder", async () => {
    const inbox = createInbox({ store: createMemoryStore() });
    const S1: Stream = {
      id: "s1",
      kind: "chat",
      members: [
        { id: "p", kind: "person", name: "P" },
        { id: "a", kind: "agent" },
      ],
      bindings: [],
    };
    await inbox.saveStream(S1);
    const inputs: string[] = [];
    let run: ReturnType<typeof createRun> | null = null;
    const source = inboxSource({
      inbox,
      reader: () => "a",
      focus: () => run?.focus() ?? [],
    });
    const r = await rig(
      async (t) => {
        inputs.push(t.input);
        // What a message_post tool call would do, with the run's scope.
        const scope = run?.scope();
        if (scope?.stream)
          await inbox.append(scope.stream, {
            author: scope.reader,
            body: { text: "收到" },
          });
        t.say("done");
      },
      [source],
    );
    run = createRun({
      reader: "a",
      conversation: "c",
      inbox,
      engine: r.engine,
      driver: r.driver,
      source,
      wake: { quietMs: 10, maxWaitMs: 50 },
      tickMs: 0,
    });
    const events: RunEvent[] = [];
    run.on((e) => events.push(e));
    try {
      await run.start();
      await inbox.append(
        "s1",
        { author: "p", body: { text: "订青岛的酒店" } },
        { basis: null },
      );
      await until(
        () => events.some((e) => e.kind === "turn_ended"),
        "turn ended",
      );
      const end = events.find((e) => e.kind === "turn_ended");
      expect(end).toMatchObject({
        end: { outcome: "completed", posted: ["s1"], unanswered: [] },
        next: null,
      });
      expect(inputs).toHaveLength(1);
      expect(inputs[0]).toContain("订青岛的酒店");
      const h = await inbox.history("s1", { limit: 10 });
      expect(h.map((e) => [e.author.id, e.text])).toEqual([
        ["p", "订青岛的酒店"],
        ["a", "收到"],
      ]);
      expect((await inbox.list("a")).length).toBe(0);
    } finally {
      await run.close();
      await r.stop();
    }
  });
});

describe("driverEvent", () => {
  const ev = (body: Record<string, unknown>, agentPath: string[] = []) =>
    ({ agentPath, ...body }) as never;
  test("background tasks start and end; foreground and ambient ones are only activity", () => {
    expect(
      driverEvent(
        ev({
          kind: "task_started",
          taskId: "t",
          taskType: "shell",
          description: "tests",
          background: true,
        }),
      ),
    ).toEqual({
      kind: "task_started",
      taskId: "t",
      type: "shell",
      title: "tests",
    });
    expect(
      driverEvent(ev({ kind: "task_started", taskId: "t", taskType: "shell" })),
    ).toEqual({ kind: "activity" });
    expect(
      driverEvent(
        ev({
          kind: "task_started",
          taskId: "t",
          taskType: "other",
          background: true,
          ambient: true,
        }),
      ),
    ).toEqual({ kind: "activity" });
    // Moved to the background later.
    expect(
      driverEvent(ev({ kind: "task_updated", taskId: "t", background: true })),
    ).toEqual({ kind: "task_started", taskId: "t" });
    expect(
      driverEvent(
        ev({
          kind: "task_ended",
          taskId: "t",
          status: "completed",
          summary: "ok",
        }),
      ),
    ).toEqual({
      kind: "task_ended",
      taskId: "t",
      status: "completed",
      summary: "ok",
    });
    // A sub-agent's own events are activity.
    expect(
      driverEvent(
        ev({ kind: "task_ended", taskId: "t", status: "completed" }, ["x"]),
      ),
    ).toEqual({ kind: "activity" });
  });

  test("what the model puts out is told from the rest", () => {
    for (const body of [
      { kind: "text_delta", text: "a" },
      { kind: "reasoning", content: {} },
      { kind: "tool_call_started", callId: "c", tool: "t" },
      { kind: "tool_call_input_delta", callId: "c", delta: "{" },
    ]) {
      expect(driverEvent(ev(body))).toEqual({ kind: "activity", output: true });
      expect(driverEvent(ev(body, ["sub"]))).toEqual({ kind: "activity" });
    }
    expect(
      driverEvent(ev({ kind: "tool_call_ended", callId: "c", result: "ok" })),
    ).toEqual({ kind: "activity" });
  });

  test("a child session's records: its turn is not ours; its usage, approvals and the exit are", () => {
    const child = (body: Record<string, unknown>) =>
      ({ agentPath: [], sessionId: "child", ...body }) as never;
    const root = (body: Record<string, unknown>) =>
      ({ agentPath: [], sessionId: "root", ...body }) as never;
    expect(
      driverEvent(
        child({ kind: "turn_ended", outcome: { kind: "completed" } }),
        "root",
      ),
    ).toEqual({ kind: "activity" });
    expect(
      driverEvent(
        root({ kind: "turn_ended", outcome: { kind: "completed" } }),
        "root",
      ),
    ).toEqual({ kind: "turn_ended", outcome: "completed" });
    expect(
      driverEvent(child({ kind: "text_delta", text: "pong" }), "root"),
    ).toEqual({ kind: "activity" });
    expect(
      driverEvent(
        child({
          kind: "task_ended",
          taskId: "grandchild",
          status: "completed",
        }),
        "root",
      ),
    ).toEqual({ kind: "activity" });
    expect(
      driverEvent(
        child({ kind: "turn_started", requestId: "r", input: "" }),
        "root",
      ),
    ).toBeNull();
    expect(
      driverEvent(
        child({ kind: "usage", usage: { tokens: { input: 5, output: 1 } } }),
        "root",
      ),
    ).toEqual({ kind: "usage", tokens: { input: 5, output: 1 } });
    expect(
      driverEvent(
        child({ kind: "app_request", requestId: "q", type: "approval" }),
        "root",
      ),
    ).toEqual({ kind: "approval", requestId: "q", type: "approval" });
    expect(driverEvent(child({ kind: "exited" }), "root")).toEqual({
      kind: "exited",
    });
    // Without the root's id every session reads as the root.
    expect(
      driverEvent(
        child({ kind: "turn_ended", outcome: { kind: "completed" } }),
      ),
    ).toEqual({ kind: "turn_ended", outcome: "completed" });
  });
});

describe("oarDriver over a runtime with child sessions", () => {
  test("a child's turn ending does not end ours; each session's usage is its own", async () => {
    let observer: (e: unknown) => void = () => {};
    const session = {
      id: "root",
      events: (o: (e: unknown) => void) => {
        observer = o;
        return () => {};
      },
      abort: async () => ({ kind: "accepted" }),
    };
    const driver = oarDriver({
      engine: { session: async () => "root", recycle: async () => null },
      live: () => session as never,
      conversation: "c",
    });
    const got: unknown[] = [];
    driver.events((e) => got.push(e));
    await driver.bind();
    let seq = 0;
    const emit = (sessionId: string, body: Record<string, unknown>) =>
      observer({
        agentPath: [],
        sessionId,
        seq: seq++,
        receivedAt: 0,
        ...body,
      });
    // The order a live codex turn that spawned one subagent reported.
    emit("root", { kind: "turn_started", requestId: "r", input: "go" });
    emit("root", {
      kind: "task_started",
      taskId: "child",
      taskType: "agent",
      background: true,
    });
    emit("child", { kind: "turn_active" });
    emit("root", {
      kind: "usage",
      usage: { tokens: { input: 100, output: 4 } },
    });
    emit("child", { kind: "text_delta", text: "pong" });
    emit("child", {
      kind: "usage",
      usage: { tokens: { input: 50, output: 1 } },
    });
    emit("child", { kind: "turn_ended", outcome: { kind: "completed" } });
    emit("root", { kind: "task_ended", taskId: "child", status: "completed" });
    emit("root", {
      kind: "usage",
      usage: { tokens: { input: 210, output: 9 } },
    });
    emit("root", { kind: "turn_ended", outcome: { kind: "completed" } });
    // A turn the child runs later, with ours ended, is not the runtime's own turn.
    emit("child", { kind: "turn_active" });
    const kinds = got.map((e) => (e as { kind: string }).kind);
    expect(kinds.filter((k) => k === "turn_ended")).toHaveLength(1);
    expect(kinds.at(-2)).toBe("turn_ended");
    expect(kinds).not.toContain("runtime_turn");
    expect(got.filter((e) => (e as { kind: string }).kind === "usage")).toEqual(
      [
        { kind: "usage", session: "root", tokens: { input: 100, output: 4 } },
        { kind: "usage", session: "child", tokens: { input: 50, output: 1 } },
        { kind: "usage", session: "root", tokens: { input: 210, output: 9 } },
      ],
    );
  });
});

describe("subagentEvents", () => {
  const at = Date.parse("2026-12-28T10:00:00.000Z");
  const on =
    (sessionId: string, agentPath: string[] = []) =>
    (body: Record<string, unknown>) =>
      ({ sessionId, agentPath, seq: 0, receivedAt: at, ...body }) as never;
  const kinds = (xs: ReturnType<typeof subagentEvents>) =>
    xs.map((x) =>
      x.kind === "subagent"
        ? `${x.agent}:${x.event.kind}${x.call ? `@${x.call}` : ""}`
        : x.kind,
    );

  test("a sub-agent in the same session: its task names it by path, its calls and model follow", () => {
    // The order claude 2.1.296 reported for one Agent call.
    const s = subagentTasks();
    const root = on("r");
    const sub = on("r", ["call-1"]);
    const all = [
      root({ kind: "tool_call_started", callId: "call-1", tool: "Agent" }),
      root({
        kind: "task_started",
        taskId: "t1",
        taskType: "agent",
        subagentType: "general-purpose",
        description: "look at the files",
        toolCallId: "call-1",
        childAgentPath: ["call-1"],
        background: false,
      }),
      sub({ kind: "model", model: "m-small" }),
      sub({
        kind: "tool_call_started",
        callId: "b1",
        tool: "Bash",
        input: "ls",
      }),
      sub({ kind: "tool_call_started", callId: "r1", tool: "Read" }),
      sub({ kind: "tool_call_ended", callId: "r1", result: "ok" }),
      sub({ kind: "tool_call_ended", callId: "b1", exitCode: 1 }),
      root({ kind: "task_updated", taskId: "t1", status: "completed" }),
      root({
        kind: "task_ended",
        taskId: "t1",
        status: "completed",
        summary: "two files",
      }),
      root({ kind: "tool_call_ended", callId: "call-1", result: "ok" }),
    ].flatMap((e) => subagentEvents(e, "r", s));
    expect(kinds(all)).toEqual([
      "call-1:started@call-1",
      "call-1:model",
      "call-1:tool_started",
      "call-1:tool_started",
      "call-1:tool_ended",
      "call-1:tool_ended",
      "call-1:ended@call-1",
    ]);
    expect(all[0]).toMatchObject({
      event: {
        kind: "started",
        at,
        type: "general-purpose",
        title: "look at the files",
      },
    });
    expect(all[5]).toMatchObject({ event: { failed: true } });
    expect(all[6]).toMatchObject({
      event: { kind: "ended", status: "completed", summary: "two files" },
    });
  });

  test("a sub-agent that is a session of its own: named by its session, its words and turns follow", () => {
    // The order codex-cli 0.162.1 reported for one spawn_agent.
    const s = subagentTasks();
    const root = on("r");
    const child = on("c1");
    const all = [
      root({
        kind: "task_started",
        taskId: "c1",
        taskType: "agent",
        nativeType: "subAgent",
        childSessionId: "c1",
        toolCallId: "item-7",
        model: "m-1",
        background: true,
      }),
      child({ kind: "turn_active" }),
      child({ kind: "text_delta", text: "po" }),
      child({ kind: "text_delta", text: "ng" }),
      child({ kind: "turn_ended", outcome: { kind: "completed" } }),
      root({ kind: "task_ended", taskId: "c1", status: "completed" }),
      // It takes up work again.
      root({ kind: "task_updated", taskId: "c1", status: "running" }),
      root({ kind: "text_delta", text: "done" }),
    ].flatMap((e) => subagentEvents(e, "r", s));
    expect(kinds(all)).toEqual([
      "c1:started@item-7",
      "c1:text",
      "c1:text",
      "c1:turn_ended",
      "c1:ended@item-7",
      "c1:started@item-7",
    ]);
    expect(all[0]).toMatchObject({
      event: { type: "subAgent", model: "m-1" },
    });
  });

  test("a task learns its sub-agent late; other tasks are no sub-agent's", () => {
    const s = subagentTasks();
    const root = on("r");
    expect(
      subagentEvents(
        root({
          kind: "task_started",
          taskId: "sh",
          taskType: "shell",
          background: true,
        }),
        "r",
        s,
      ),
    ).toEqual([]);
    expect(
      subagentEvents(
        root({
          kind: "task_started",
          taskId: "t",
          taskType: "agent",
          subagentType: "Explore",
        }),
        "r",
        s,
      ),
    ).toEqual([]);
    expect(
      kinds(
        subagentEvents(
          root({ kind: "task_updated", taskId: "t", childAgentPath: ["x"] }),
          "r",
          s,
        ),
      ),
    ).toEqual(["x:started"]);
    // A sub-agent's own sub-agent is named by its whole path, and says who started it.
    const nested = subagentEvents(
      on("r", ["x"])({
        kind: "task_started",
        taskId: "t2",
        taskType: "agent",
        toolCallId: "k",
        childAgentPath: ["x", "k"],
      }),
      "r",
      s,
    );
    expect(nested[0]).toMatchObject({ agent: "x/k", call: "k", parent: "x" });
    // The root's own events are no sub-agent's.
    expect(
      subagentEvents(root({ kind: "text_delta", text: "hi" }), "r", s),
    ).toEqual([]);
  });

  test("usage: the root's own part goes with the total that covers more", () => {
    expect(
      driverEvent(
        on("r")({
          kind: "usage",
          usage: {
            tokens: { input: 60, output: 6 },
            total: { input: 100, output: 10 },
          },
        }),
        "r",
      ),
    ).toEqual({
      kind: "usage",
      tokens: { input: 100, output: 10 },
      own: { input: 60, output: 6 },
    });
    expect(
      driverEvent(
        on("r")({ kind: "usage", usage: { tokens: { input: 5, output: 1 } } }),
        "r",
      ),
    ).toEqual({ kind: "usage", tokens: { input: 5, output: 1 } });
  });
});

describe("oar driver: a steer's images", () => {
  test("go as their paths to a session that takes none, as images to one that does", async () => {
    const image = { path: "/tmp/a.png", mediaType: "image/png" } as const;
    for (const takes of [false, true]) {
      const steered: { text: string; images?: unknown }[] = [];
      const driver = oarDriver({
        conversation: "c",
        engine: { session: async () => "one", recycle: async () => undefined },
        live: sessions((id) => ({
          id,
          capabilities: { images: takes },
          events: () => () => {},
          records: () => [],
          steer: async (text: string, o: { images?: unknown }) => {
            steered.push({ text, ...(o.images ? { images: o.images } : {}) });
            return { kind: "accepted", requestId: "r1" };
          },
        })),
        imagesText: (paths: readonly string[]) => `files: ${paths.join(" ")}`,
      } as unknown as Parameters<typeof oarDriver>[0]);
      await driver.bind();
      await driver.steer("look", [image]);
      expect(steered).toEqual([
        takes
          ? { text: "look", images: [image] }
          : { text: "look\n\nfiles: /tmp/a.png" },
      ]);
    }
  });
});
