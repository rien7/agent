import { describe, expect, test } from "bun:test";
import { BridgeError } from "@rien7/agent-inbox/bridges";
import { OWNER, rig, STREAM, sleep, until } from "./bridged.ts";

describe("typing", () => {
  test("shown in the turn's chat while the turn runs, again before it goes away, and no more after", async () => {
    const r = await rig({ bridge: { typing: { ms: 20 } } });
    expect(r.x.typings).toEqual([]);
    await r.say("hi");
    await r.active();
    await until(() => r.x.typings.length >= 3, "shown again");
    expect(r.x.typings[0]).toEqual({ chat: "c1" });
    await r.end();
    await sleep(5);
    const n = r.x.typings.length;
    await sleep(60);
    expect(r.x.typings).toHaveLength(n);
    await r.agent.close();
  });

  test("a bridge that does not say how long is asked again in its own time, not at once", async () => {
    const r = await rig({ bridge: { typing: {} } });
    await r.say("hi");
    await r.active();
    await until(() => r.x.typings.length === 1, "shown");
    await sleep(60);
    expect(r.x.typings).toHaveLength(1);
    await r.end();
    await r.agent.close();
  });

  test("a turn about another stream, or in a chat it may not write to, shows none", async () => {
    const r = await rig({ bridge: { typing: { ms: 20 } } });
    await r.inTurn(async () => void (await sleep(40)));
    expect(r.x.typings).toEqual([]);
    await r.agent.close();

    const refused = await rig({
      bridge: { typing: { ms: 20 } },
      agent: { writesTo: () => false },
    });
    await refused.say("hi");
    await refused.active();
    await sleep(40);
    expect(refused.x.typings).toEqual([]);
    await refused.end();
    await refused.agent.close();
  });

  test("a call that fails is tried again and the turn goes on; one that fails for good is not", async () => {
    const run = async (fail: () => Error) => {
      const r = await rig({ bridge: { typing: { ms: 10, fail } } });
      await r.say("hi");
      await r.active();
      await until(() => r.x.typings.length >= 1, "tried");
      await sleep(60);
      expect(r.agent.run.current()?.state).toBe("active");
      await r.end();
      await r.agent.close();
      return r.x.typings.length;
    };
    expect(await run(() => new Error("down"))).toBeGreaterThan(1);
    expect(await run(() => new BridgeError("gone", { retryable: false }))).toBe(
      1,
    );
    expect(
      await run(
        () =>
          new BridgeError("slow down", {
            retryable: true,
            retryAfterMs: 60_000,
          }),
      ),
    ).toBe(1);
  });

  test("not while a person's answer is waited for, nor once the turn is being stopped", async () => {
    const r = await rig({ bridge: { typing: { ms: 20 } } });
    await r.say("hi");
    await r.active();
    await until(() => r.x.typings.length >= 1, "shown");
    r.c.driver.emit({ kind: "approval", requestId: "q", type: "permission" });
    await sleep(5);
    const waiting = r.x.typings.length;
    await sleep(60);
    expect(r.x.typings).toHaveLength(waiting);
    r.c.driver.emit({ kind: "approval_answered", requestId: "q" });
    await until(() => r.x.typings.length > waiting, "shown again");
    r.c.driver.abortEnds = false;
    void r.agent.run.stop();
    await sleep(5);
    const stopping = r.x.typings.length;
    await sleep(60);
    expect(r.x.typings).toHaveLength(stopping);
    await r.agent.close();
  });

  test("not for a turn stopped before the runtime took it", async () => {
    const r = await rig({ bridge: { typing: { ms: 20 } } });
    r.c.driver.abortEnds = false;
    const states: string[] = [];
    r.agent.on((e) => {
      if (e.kind === "turn_starting") void r.agent.run.stop();
      if (e.kind === "turn_started") states.push(e.turn.state);
    });
    await r.say("hi");
    await until(() => states.length === 1, "taken");
    await sleep(60);
    expect(states).toEqual(["stopping"]);
    expect(r.x.typings).toEqual([]);
    await r.agent.close();
  });

  test("a request from between turns does not hide it", async () => {
    const r = await rig({ bridge: { typing: { ms: 20 } } });
    r.c.driver.emit({ kind: "approval", requestId: "q", type: "permission" });
    for (const text of ["hi", "again"]) {
      const n = r.x.typings.length;
      await r.say(text);
      await r.active();
      await until(() => r.x.typings.length > n, `shown: ${text}`);
      await r.end();
    }
    expect(r.agent.activity().approvals.map((a) => a.requestId)).toEqual(["q"]);
    await r.agent.close();
  });

  test("a stream in two chats shows it in each", async () => {
    const r = await rig({
      bridge: { typing: { ms: 1_000 } },
      agent: { writesTo: "anyone" },
    });
    const st = await r.inbox.stream(STREAM);
    if (!st) throw new Error("no stream");
    await r.inbox.saveStream({
      ...st,
      members: [...st.members, OWNER],
      bindings: [
        ...st.bindings,
        { bridge: "x", chat: "c2", thread: "t" },
        { bridge: "other", chat: "c3" },
      ],
    });
    await r.say("hi");
    await r.active();
    await until(() => r.x.typings.length === 2, "both");
    expect(r.x.typings).toEqual([{ chat: "c1" }, { chat: "c2", thread: "t" }]);
    await r.end();
    await r.agent.close();
  });
});
