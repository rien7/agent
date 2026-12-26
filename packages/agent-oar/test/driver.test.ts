import { describe, expect, test } from "bun:test";
import { scriptedRuntime } from "@botiverse/oar/testing";
import { createContext, memoryContextStore } from "@rien7/agent-context";
import {
  createInbox,
  createMemoryStore,
  inboxSource,
  type Stream,
} from "@rien7/agent-inbox";
import { createRun, type RunEvent } from "@rien7/agent-run";
import { driverContract } from "@rien7/agent-run/testkit";
import { oarHost } from "../src/context.ts";
import { driverEvent, oarDriver } from "../src/driver.ts";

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
});
