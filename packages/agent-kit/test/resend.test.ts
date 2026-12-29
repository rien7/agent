/** A turn that outgrew the context, sent again: what it did is shown, and its writes are not repeated. */
import { describe, expect, test } from "bun:test";
import {
  createInbox,
  createMemoryStore,
  type Stream,
} from "@rien7/agent-inbox";
import type { RunEvent } from "@rien7/agent-run";
import { defineTool, ok, s } from "@rien7/agent-tools";
import { createAgent, memoryKv } from "../src/index.ts";
import { scriptedAdapter } from "../src/testing.ts";

const until = async (cond: () => boolean, what: string, ms = 2_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};
const chat: Stream = {
  id: "chat",
  kind: "chat",
  members: [
    { id: "p", kind: "person" },
    { id: "a", kind: "agent" },
  ],
  bindings: [],
};

async function rig() {
  const inbox = createInbox({ store: createMemoryStore() });
  await inbox.saveStream(chat);
  const runtime = scriptedAdapter();
  const ran: string[] = [];
  const agent = await createAgent({
    id: "a",
    inbox,
    runtime,
    chat: "chat",
    store: memoryKv(),
    tools: [
      defineTool({
        name: "pay",
        description: "Pay it.",
        input: s.object({ to: s.string() }),
        effect: "write",
        run: ({ to }) => {
          ran.push(to);
          return ok({ to }, `paid ${to}`);
        },
      }),
    ],
    wake: { quietMs: 5, maxWaitMs: 20 },
    run: { noticeMs: 5, tickMs: 0 },
  });
  const events: RunEvent[] = [];
  agent.run.on((e) => events.push(e));
  await agent.start();
  const c = () => {
    const at = runtime.conversations.get("agent:a");
    if (!at) throw new Error("not attached");
    return at;
  };
  const say = (text: string) =>
    inbox.append("chat", { author: "p", body: { text } }, { basis: null });
  /** The runtime makes a call; `run`: what it does. */
  let n = 0;
  const call = async (
    tool: string,
    input: unknown,
    run?: () => Promise<unknown>,
  ) => {
    const sink = c().host.sink(c().host.opens.at(-1)?.session ?? "");
    const at = new Date().toISOString();
    const callId = `${++n}`;
    sink.record({
      kind: "tool_started",
      at,
      callId,
      tool,
      input: JSON.stringify(input),
    });
    const out = await run?.();
    if (run) sink.record({ kind: "tool_ended", at, callId, failed: false });
    return out;
  };
  const end = (failure?: string) => {
    c()
      .host.sink(c().host.opens.at(-1)?.session ?? "")
      .record({ kind: "turn_ended", at: new Date().toISOString() });
    c().driver.emit(
      failure
        ? { kind: "turn_ended", outcome: "failed", failure, reason: "too long" }
        : { kind: "turn_ended", outcome: "completed" },
    );
  };
  const active = (sends: number) =>
    until(
      () =>
        c().sent().length === sends && agent.run.current()?.state === "active",
      `send ${sends}`,
    );
  const ends = () =>
    events.flatMap((e) => (e.kind === "turn_ended" ? [e] : []));
  await say("go");
  await until(() => agent.run.current()?.state === "active", "first turn");
  return { agent, ran, c, call, end, active, ends };
}

const opened = (o: unknown) => JSON.stringify(o);

describe("a turn that outgrew the context", () => {
  test("is sent again in a new session that shows what it did; its write is not repeated", async () => {
    const r = await rig();
    const id = r.agent.run.current()?.id;
    const pay = () => r.agent.call("pay", { to: "x" });
    await r.call("mcp__tools__pay", { to: "x" }, pay);
    await r.call("Bash", { command: "make release" }, async () => {});
    await r.call("Bash", { command: "publish" });
    r.end("input_too_large");
    await r.active(2);

    expect(r.agent.run.current()).toMatchObject({ id, renewed: 1 });
    const { host } = r.c();
    expect(host.opens.map((o) => o.session)).toEqual(["s1", "s2"]);
    expect(host.closed).toEqual(["s1"]);
    expect(host.sends.map((x) => [x.session, x.messageId])).toEqual([
      ["s1", id ?? ""],
      ["s2", id ?? ""],
    ]);
    expect(host.sends[1]?.text.endsWith(host.sends[0]?.text ?? "?")).toBe(true);
    // The runtime's own calls and the kit's; the receipt says what it came to.
    const text = opened(host.opens[1]?.opening);
    expect(text).toMatch(/✓ [\d:]+ mcp__tools__pay/);
    expect(text).toMatch(/✓ [\d:]+ Bash make release/);
    expect(text).toMatch(/\? [\d:]+ Bash publish/);
    expect(text).toMatch(/✓ pay .* → paid x/);

    // Asked for again all the same, it gets the recorded result.
    expect((await pay()).text).toContain("already ran in this turn");
    expect(r.ran).toEqual(["x"]);
    r.end();
    await until(() => r.ends().length === 2, "done");
    expect(r.ends()[1]?.end.outcome).toBe("completed");
    await r.agent.close();
  });

  test("on a new session's first call it is not sent again, and the record says why", async () => {
    const r = await rig();
    r.end("input_too_large");
    await until(() => r.ends().length === 1, "ended");
    expect(r.ends()[0]).toMatchObject({
      next: null,
      end: { outcome: "failed", failure: "input_too_large" },
    });
    expect(r.ends()[0]?.end.reason).toContain("own input is too large");
    expect(r.c().sent()).toHaveLength(1);
    await r.agent.close();
  });

  test("a second time it fails", async () => {
    const r = await rig();
    await r.call("Bash", { command: "one" }, async () => {});
    r.end("input_too_large");
    await r.active(2);
    await r.call("Bash", { command: "two" }, async () => {});
    r.end("input_too_large");
    await until(() => r.ends().length === 2, "ended");
    expect(r.ends()[1]).toMatchObject({
      next: null,
      end: { outcome: "failed", failure: "input_too_large" },
    });
    await until(() => r.agent.run.current() === null, "idle");
    expect(r.c().sent()).toHaveLength(2);
    await r.agent.close();
  });
});
