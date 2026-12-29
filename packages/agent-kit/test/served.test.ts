/**
 * An agent served over the bridge protocol: what it is doing and what it
 * asks, as a peer gets them. `follow` takes an `Agent` as it is, and
 * `serveBridge({ asks })` takes `servedAsks`.
 */
import { describe, expect, test } from "bun:test";
import {
  type PeerActivity,
  type ProtocolBridge,
  peerAskOf,
  protocolBridge,
  type ServeBridgeOptions,
  serveBridge,
} from "@rien7/agent-bridges/protocol";
import {
  createInbox,
  createMemoryStore,
  defaultDeliver,
  type Inbox,
  type Member,
} from "@rien7/agent-inbox";
import { runBridges } from "@rien7/agent-inbox/bridges";
import { defineTool, holdWhen, ok, s } from "@rien7/agent-tools";
import {
  type AgentOptions,
  answerAsk,
  askAt,
  askBody,
  askOf,
  asyncTool,
  createAgent,
  inboxApprove,
  memoryKv,
  servedAsks,
} from "../src/index.ts";
import { asks } from "../src/plugins/asks.ts";
import { crew } from "../src/plugins/crew.ts";
import { scriptedAdapter } from "../src/testing.ts";

const until = async (
  cond: () => boolean | Promise<boolean>,
  what: string,
  ms = 3_000,
) => {
  const end = Date.now() + ms;
  while (!(await cond())) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 3));
  }
};

const APP: Member = { id: "p", kind: "person" };

/** An agent with one chat, and the app at its other end as a client with a record of its own. */
async function rig(
  o: {
    agent?: (inbox: Inbox) => Partial<AgentOptions>;
    serve?: Partial<ServeBridgeOptions>;
  } = {},
) {
  const inbox = createInbox({
    store: createMemoryStore(),
    // Asks of approvals are events: this host has them sent too.
    deliver: (d) =>
      d.entry.kind === "event" && askOf(d.entry.body)
        ? d.stream.bindings
        : defaultDeliver(d),
  });
  await inbox.saveStream({
    id: "chat",
    kind: "chat",
    members: [APP, { id: "a", kind: "agent" }],
    bindings: [{ bridge: "p", chat: "c" }],
  });
  const runtime = scriptedAdapter();
  const agent = await createAgent({
    id: "a",
    inbox,
    runtime,
    chat: "chat",
    wake: { quietMs: 2, maxWaitMs: 10 },
    run: { noticeMs: 3, tickMs: 0 },
    ...o.agent?.(inbox),
  });
  const served = serveBridge({
    inbox,
    self: { id: "a", kind: "agent" },
    peer: (t) => (t === "app" ? APP : null),
    everyMs: 20,
    activity: true,
    asks: servedAsks(inbox),
    ...o.serve,
  });
  const unfollow = served.follow(agent);
  await agent.start();
  const c = runtime.conversations.get("agent:a");
  if (!c) throw new Error("not attached");

  const bridge: ProtocolBridge = await protocolBridge({
    id: "a",
    url: "http://agent.test",
    token: "app",
    fetch: served.fetch,
  });
  const app = createInbox({ store: createMemoryStore() });
  await app.saveStream({
    id: "h",
    kind: "chat",
    members: [{ id: "me", kind: "person" }],
    bindings: [{ bridge: "a", chat: "c" }],
  });
  const place = new Map<string, unknown>();
  const heard: PeerActivity[] = [];
  bridge.on((a) => heard.push(a));
  const running = runBridges({
    inbox: app,
    bridges: [bridge],
    kv: () => ({
      get: async (k) => place.get(k),
      set: async (k, v) => void place.set(k, v),
    }),
  });
  const say = async (text: string, replyTo?: number) => {
    const r = await app.append(
      "h",
      {
        author: "me",
        body: { text },
        ...(replyTo === undefined ? {} : { replyTo }),
      },
      { basis: null },
    );
    if (r.status === "held") throw new Error("held");
    await app.sync([bridge]);
    return (await app.refs("h", r.entry.seq))[0]?.externalId as string;
  };
  return {
    inbox,
    agent,
    served,
    c,
    bridge,
    app,
    heard,
    say,
    now: () => bridge.activity()[0],
    active: () =>
      until(() => agent.run.current()?.state === "active", "a turn"),
    async end() {
      c.driver.emit({ kind: "turn_ended", outcome: "completed" });
      await until(() => agent.activity().turn === null, "idle");
    },
    async close() {
      unfollow();
      await running.close();
      served.close();
      await agent.close();
    },
  };
}

/** Opens when told to. */
function gate() {
  let open: () => void = () => undefined;
  const opened = new Promise<void>((r) => {
    open = r;
  });
  return { open, opened };
}
const fetching = (g: ReturnType<typeof gate>) =>
  defineTool({
    name: "fetch",
    title: "Fetch a page",
    description: "Fetch.",
    input: s.object({ url: s.string() }),
    effect: "read",
    run: async () => {
      await g.opened;
      return ok({}, "the hunter2 page");
    },
  });

describe("an agent's activity, at a peer", () => {
  test("a turn with its call, and the messages it was begun with and steered", async () => {
    const g = gate();
    const r = await rig({
      agent: () => ({ tools: [fetching(g)], turnPolicies: [] }),
    });
    const one = await r.say("one");
    await r.active();
    await until(
      () => r.now()?.messages?.[0]?.state === "shown",
      "the turn has it",
    );
    expect(r.now()).toMatchObject({
      chat: "c",
      by: { id: "a", kind: "agent" },
      turn: { state: "active" },
      messages: [{ id: one, state: "shown" }],
    });
    const call = r.agent.call("fetch", { url: "http://hunter2" });
    await until(() => r.now()?.calls !== undefined, "the call");
    expect(r.now()?.calls).toEqual([
      { tool: "fetch", title: "Fetch a page", since: expect.any(String) },
    ]);
    const two = await r.say("two");
    await until(
      () => r.now()?.messages?.at(-1)?.state === "steered",
      "steered in",
    );
    expect(r.now()?.messages).toEqual([
      { id: one, state: "shown" },
      { id: two, state: "steered" },
    ]);
    // Where the runtime cannot take it, it waits behind the turn.
    r.c.driver.canSteer = false;
    const three = await r.say("three");
    await until(() => r.now()?.messages?.length === 3, "the third");
    await new Promise((ok) => setTimeout(ok, 40));
    expect(r.now()?.messages?.at(-1)).toEqual({ id: three, state: "unread" });
    g.open();
    await call;
    await until(() => r.now()?.calls === undefined, "the call's end");
    expect(JSON.stringify(r.heard)).not.toContain("hunter2");
    // The next turn is begun with it.
    r.c.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => {
      const now = r.now();
      return now?.messages?.some((m) => m.id === three && m.state === "shown")
        ? now.messages.length === 1
        : false;
    }, "the next turn");
    await r.inbox.done("a", "chat");
    await r.end();
    await until(() => r.bridge.activity().length === 0, "nothing more");
    await r.close();
  });

  test("held by a wake rule; waiting on a person; stalled", async () => {
    let quiet = true;
    const until_ = Date.now() + 60_000;
    const r = await rig({
      agent: () => ({
        wake: {
          quietMs: 1,
          maxWaitMs: 2,
          classify: (i) =>
            i.unread > 0 ? (quiet ? "auto" : "person") : "never",
          quietHours: () => (quiet ? until_ : null),
        },
        turnPolicies: [],
        run: { noticeMs: 3, tickMs: 0, watchdogMs: 60, graceMs: 60 },
      }),
    });
    const id = await r.say("later");
    await until(() => r.now()?.held?.by === "quiet_hours", "held");
    expect(r.now()).toMatchObject({
      held: { by: "quiet_hours", until: new Date(until_).toISOString() },
      messages: [{ id, state: "unread" }],
    });
    expect(r.now()).not.toHaveProperty("turn");
    quiet = false;
    r.agent.run.poke();
    await r.active();
    r.c.driver.emit({ kind: "approval", requestId: "q", type: "permission" });
    await until(() => r.now()?.approvals !== undefined, "it waits");
    expect(r.now()?.approvals).toEqual([
      { id: "q", kind: "permission", since: expect.any(String) },
    ]);
    r.c.driver.abortEnds = false;
    r.c.driver.emit({ kind: "approval_answered", requestId: "q" });
    await until(() => r.now()?.turn?.stalled !== undefined, "stalled");
    expect(r.now()?.turn?.state).toBe("stopping");
    expect(r.now()?.turn?.stalled?.quietMs).toBeGreaterThanOrEqual(50);
    await until(() => r.now()?.turn === undefined, "stopped");
    await r.close();
  });

  test("a job whose result goes to the chat, and a crew's task started from it", async () => {
    const g = gate();
    const runtime = scriptedAdapter();
    const r = await rig({
      agent: () => ({
        plugins: [
          crew({
            worker: {},
            profiles: { any: { description: "x", runtime } },
          }),
          {
            name: "jobs",
            setup: (ctx) => ({
              tools: [
                asyncTool(ctx, {
                  name: "build",
                  title: "Build it",
                  description: "Build.",
                  input: s.object({ what: s.string() }),
                  effect: "write",
                  run: async () => {
                    await g.opened;
                    return ok({}, "built");
                  },
                }),
              ],
            }),
          },
        ],
      }),
    });
    await r.say("go");
    await r.active();
    await r.agent.call("build", { what: "hunter2" });
    await until(() => r.now()?.work !== undefined, "the job");
    expect(r.now()?.work).toEqual([
      {
        id: expect.any(String),
        plugin: "jobs",
        title: "Build it",
        tool: "build",
        since: expect.any(String),
        cancellable: true,
      },
    ]);
    await r.agent.call("task_start", {
      title: "look",
      brief: "hunter2",
      profile: "any",
    });
    await until(() => r.agent.activity().work.length === 2, "the task");
    // It has a stream of its own, and was started from the chat.
    await until(() => r.now()?.work?.length === 2, "the task, there");
    const task = r.agent.activity().work.find((w) => w.plugin === "crew");
    expect(task).toMatchObject({ stream: task?.id, origin: "chat" });
    expect(r.now()?.work?.[1]).toMatchObject({
      id: task?.id,
      plugin: "crew",
      title: "look",
      agent: task?.agent,
      cancellable: true,
    });
    // Its worker is not in the chat: what that does is not told.
    await until(
      () => r.agent.activity().workers[0]?.turn?.state === "active",
      "the worker's turn",
    );
    await new Promise((ok) => setTimeout(ok, 40));
    expect(r.heard.every((a) => a.chat === "c" && a.by.id === "a")).toBe(true);
    await r.agent.cancel({ plugin: "crew", id: task?.id ?? "" }, { by: "p" });
    await until(() => r.now()?.work?.length === 1, "the task's end");
    expect(JSON.stringify(r.heard)).not.toContain("hunter2");
    g.open();
    await r.close();
  });
});

describe("an agent's asks, at a peer", () => {
  const theAsk = async (r: Awaited<ReturnType<typeof rig>>) => {
    const all = await r.app.history("h", { limit: 50 });
    const e = all.find((x) => peerAskOf(x));
    const id = e && (await r.app.refs("h", e.seq))[0]?.externalId;
    return e && id ? { id, seq: e.seq, ask: peerAskOf(e) } : undefined;
  };

  test("its own: rendered from data, answered by option, shown as answered", async () => {
    const r = await rig({ agent: () => ({ plugins: [asks()] }) });
    await r.say("paint it");
    await r.active();
    await r.agent.call("ask_person", {
      question: "Which?",
      options: ["Red", "Blue"],
      recommended: "Blue",
    });
    await until(async () => (await theAsk(r)) !== undefined, "the ask");
    const got = await theAsk(r);
    expect(got?.ask).toEqual({
      kind: "agent",
      title: "Which?",
      options: [
        { id: "1", label: "Red" },
        { id: "2", label: "Blue" },
      ],
      recommended: "2",
      mayAnswer: true,
    });
    await r.bridge.answer?.({ chat: "c" }, got?.id ?? "", "2", { key: "k" });
    const seq = (await r.inbox.history("chat", { limit: 9 })).find((e) =>
      askOf(e),
    )?.seq as number;
    expect((await askAt(r.inbox, "chat", seq))?.decision).toMatchObject({
      state: "answered",
      choice: "2",
      by: "p",
    });
    // The agent's edit of the ask comes as data as well.
    await until(
      async () => (await theAsk(r))?.ask?.done === "answered",
      "done",
    );
    await expect(
      r.bridge.answer?.({ chat: "c" }, got?.id ?? "", "1", { key: "k2" }),
    ).rejects.toThrow("no answer any more");
    await r.end();
    await r.close();
  });

  test("an approval: a reply in the app's own record is the same answer", async () => {
    const save = defineTool({
      name: "save",
      description: "Save.",
      input: s.object({ text: s.string() }),
      effect: "write",
      run: ({ text }) => ok({ text }, "saved"),
    });
    const r = await rig({
      agent: (inbox) => ({
        tools: [save],
        calls: {
          policies: [
            holdWhen({ match: (t) => t.name === "save", reason: "confirmed" }),
          ],
        },
        approve: inboxApprove({ inbox }).approve,
      }),
    });
    await r.say("save it");
    await r.active();
    await r.agent.call("save", { text: "x" });
    await until(async () => (await theAsk(r)) !== undefined, "the ask");
    const got = await theAsk(r);
    expect(got?.ask).toMatchObject({ kind: "tool", mayAnswer: true });
    expect(got?.ask?.options.find((o) => o.id === "always")?.lasting).toBe(
      true,
    );
    // What is the kit's own business stays there.
    for (const k of ["id", "for", "tool", "home", "apply"])
      expect(got?.ask).not.toHaveProperty(k);
    const label = got?.ask?.options[0]?.label as string;
    await r.say(label, got?.seq);
    expect((await r.agent.call("save", { text: "x" })).result.ok).toBe(true);
    await r.close();
  });

  for (const way of ["by option", "as text"] as const)
    for (const apply of [false, true])
      test(`"always" from an agent the host lets answer allows once, never for good (${way}${apply ? ", run on the answer" : ""})`, async () => {
        const B: Member = { id: "b", kind: "agent" };
        const kv = memoryKv();
        let ran = 0;
        const save = defineTool({
          name: "save",
          description: "Save.",
          input: s.object({ text: s.string() }),
          effect: "write",
          run: ({ text }) => {
            ran++;
            return ok({ text }, "saved");
          },
        });
        const r = await rig({
          serve: { peer: (t) => (t === "app" ? APP : t === "b" ? B : null) },
          agent: (inbox) => ({
            tools: [save],
            calls: {
              policies: [
                holdWhen({
                  match: (t) => t.name === "save",
                  reason: "confirmed",
                  ...(apply ? { apply: "on_answer" as const } : {}),
                }),
              ],
            },
            approve: inboxApprove({ inbox, store: kv, who: () => ["b", "p"] })
              .approve,
          }),
        });
        await r.say("save it");
        await r.active();
        // Once its turn runs: with a third in the chat a message wakes nobody.
        const st = await r.inbox.stream("chat");
        if (!st) throw new Error("no chat");
        await r.inbox.saveStream({
          ...st,
          members: [...st.members, B],
          bindings: [...st.bindings, { bridge: "b", chat: "cb" }],
        });
        const post = (path: string, body: object) =>
          r.served.fetch(
            new Request(`http://agent.test${path}`, {
              method: "POST",
              headers: { authorization: "Bearer b" },
              body: JSON.stringify({ chat: "cb", ...body }),
            }),
          );
        const held = async (text: string) => {
          expect((await r.agent.call("save", { text })).result).toMatchObject({
            ok: false,
            error: { code: "held" },
          });
          const all = await r.inbox.history("chat", { limit: 50 });
          return all.filter((e) => askOf(e)).at(-1)?.seq as number;
        };
        const seq = await held("x");
        await r.inbox.sync([r.served.bridge(B)]);
        const id = (await r.inbox.refs("chat", seq)).find(
          (x) => x.bridge === "b",
        )?.externalId as string;
        const res =
          way === "by option"
            ? await post(`/messages/${encodeURIComponent(id)}/answer`, {
                key: "k",
                option: "always",
              })
            : await post("/messages", {
                key: "k",
                text: "always",
                replyTo: id,
              });
        expect(res.status).toBe(200);
        await r.agent.call("save", { text: "x" });
        await until(() => ran === 1, "allowed once");
        // Another call is asked about again: nothing was granted for good.
        const next = await held("y");
        expect(next).toBeGreaterThan(seq);
        expect(await kv.get("always|a|tool:save")).toBeUndefined();
        // From a person the same answer is one for good.
        await r.inbox.append(
          "chat",
          { author: "p", body: { text: "always" }, replyTo: next },
          { basis: null },
        );
        await r.agent.call("save", { text: "y" });
        await until(
          async () => (await kv.get("always|a|tool:save")) != null,
          "the grant",
        );
        expect(await kv.get("always|a|tool:save")).toMatchObject({
          by: "p",
          ask: { stream: "chat", seq: next },
        });
        await r.close();
      });

  test("a worker's question: its words and options as data, answered from there, and the worker has it", async () => {
    const runtime = scriptedAdapter();
    const team = crew({
      profiles: { any: { description: "x", runtime } },
      run: { wake: { quietMs: 2, maxWaitMs: 10 }, noticeMs: 3, tickMs: 0 },
    });
    const r = await rig({ agent: () => ({ plugins: [team] }) });
    await r.say("go");
    await r.active();
    await r.agent.call("task_start", {
      title: "look",
      brief: "look",
      profile: "any",
    });
    const [task] = await team.crew().list();
    const w = () => runtime.conversations.get(`task:${task?.id}`);
    await until(() => w()?.sent().length === 1, "the worker's turn");
    await w()?.call("task_report", {
      status: "question",
      text: "Which?",
      options: ["Red", "Blue"],
      recommended: "Blue",
    });
    w()?.driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(async () => (await theAsk(r)) !== undefined, "the ask");
    const got = await theAsk(r);
    expect(got?.ask).toEqual({
      kind: "worker",
      title: "Which?",
      task: { ref: task?.ref as string, title: "look" },
      options: [
        { id: "1", label: "Red" },
        { id: "2", label: "Blue" },
      ],
      recommended: "2",
      text: true,
      mayAnswer: true,
    });
    await until(() => r.now()?.work?.[0]?.status === "waiting", "waiting");
    await r.bridge.answer?.({ chat: "c" }, got?.id ?? "", "2", { key: "k" });
    await until(() => w()?.sent().length === 2, "the worker is woken");
    expect(w()?.sent()[1]).toContain("Blue");
    await until(
      async () => (await theAsk(r))?.ask?.done === "answered",
      "done",
    );
    await expect(
      r.bridge.answer?.({ chat: "c" }, got?.id ?? "", "1", { key: "k2" }),
    ).rejects.toThrow("no answer any more");
    await r.close();
  });

  test("who may answer is `mayAnswer`: neither an agent nor who was not asked", async () => {
    const r = await rig();
    const port = servedAsks(r.inbox);
    const post = async (who?: string[]) => {
      const e = await r.inbox.append(
        "chat",
        {
          author: "a",
          body: askBody({
            id: "x",
            for: "a",
            kind: "agent",
            title: "?",
            options: [
              { id: "1", label: "Yes" },
              { id: "2", label: "yes" },
            ],
            ...(who ? { who } : {}),
          }),
        },
        { basis: null },
      );
      if (e.status === "held") throw new Error("held");
      return e.entry;
    };
    const members = [APP, { id: "b", kind: "agent" as const }];
    const may = (e: Awaited<ReturnType<typeof post>>) =>
      members.map((m) => port.of(e, m, members)?.mayAnswer);
    const open = await post();
    expect(may(open)).toEqual([true, false]);
    expect(may(await post(["q"]))).toEqual([false, false]);
    // By option, also where two read the same.
    expect(["1", "2", "3"].map((o) => port.reply(open, o))).toEqual([
      "Yes",
      "2",
      undefined,
    ]);
    const ask = askOf(open.body);
    if (!ask) throw new Error("no ask");
    expect(await port.open(open)).toBe(true);
    await answerAsk(r.inbox, "chat", {
      ask,
      seq: open.seq,
      by: "p",
      choice: "2",
    });
    expect((await askAt(r.inbox, "chat", open.seq))?.decision).toMatchObject({
      choice: "2",
    });
    expect(await port.open(open)).toBe(false);
    await r.close();
  });
});
