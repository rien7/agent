/** Plugins used by mount point: one tool with a parameter, routed, judged and kept by it. */
import { describe, expect, test } from "bun:test";
import {
  createInbox,
  createMemoryStore,
  type Stream,
} from "@rien7/agent-inbox";
import { defineTool, holdWhen, ok, s, type Tool } from "@rien7/agent-tools";
import {
  type AgentPlugin,
  type ApprovalRequest,
  answerAsk,
  asksIn,
  createAgent,
  createReceipts,
  type DomainInfo,
  domainsText,
  inboxApprove,
  type MountPoint,
  type Mounts,
  memoryKv,
  prefixKv,
  type ToolSet,
  type TurnScope,
  withPrefix,
} from "../src/index.ts";
import { crew } from "../src/plugins/crew.ts";
import { reminders } from "../src/plugins/reminders.ts";
import { scriptedAdapter } from "../src/testing.ts";

const until = async (
  cond: () => boolean | Promise<boolean>,
  what: string,
  ms = 5_000,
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
const point = (
  id: string,
  plugins: string[],
  more: Partial<MountPoint> = {},
): MountPoint => ({ id, plugins, open: true, ...more });

/** Notes of each mount point. */
const notes = (extra: Partial<ToolSet> = {}) => {
  const data = new Map<string, string[]>();
  const plugin: AgentPlugin = {
    name: "notes",
    setup: () => ({
      tools: [
        {
          tools: [
            defineTool({
              name: "note_add",
              description: "Add a note.",
              input: s.object({ text: s.string() }),
              effect: "write",
              run: ({ text }, c: { scope: { of: string; all: string[] } }) => {
                c.scope.all.push(text);
                return ok({ at: c.scope.of }, `added to ${c.scope.of}`);
              },
            }) as Tool<never>,
            defineTool({
              name: "note_mine",
              description: "Says it back.",
              input: s.object({ own: s.string() }),
              effect: "read",
              run: (input, c: { scope: { of: string } }) =>
                ok(input, `${c.scope.of}: ${input.own}`),
            }) as Tool<never>,
          ],
          scope: (t: TurnScope) => {
            const of = t.mount ?? "none";
            const all = data.get(of) ?? [];
            data.set(of, all);
            return { of, all };
          },
          exposure: "discover",
          ...extra,
        } as ToolSet,
      ],
    }),
  };
  return { plugin, data };
};

async function rig(
  points: MountPoint[],
  options: Partial<Parameters<typeof createAgent>[0]> = {},
  mounts: Partial<Mounts> = {},
) {
  const inbox = options.inbox ?? createInbox({ store: createMemoryStore() });
  await inbox.saveStream(CHAT);
  const runtime = scriptedAdapter();
  const agent = await createAgent({
    id: "a",
    inbox,
    runtime,
    chat: "chat",
    mounts: { points: () => points, plugins: ["notes"], ...mounts },
    wake: { quietMs: 5, maxWaitMs: 20 },
    run: { noticeMs: 5, tickMs: 0 },
    ...options,
  });
  await agent.start();
  const conv = () => {
    const c = runtime.conversations.get("agent:a");
    if (!c) throw new Error("not attached");
    return c;
  };
  const turn = async (text = "hi") => {
    await inbox.append(
      "chat",
      { author: "p", body: { text } },
      { basis: null },
    );
    await until(() => agent.run.current()?.state === "active", "a turn");
  };
  const end = async () => {
    conv().driver.emit({ kind: "turn_ended", outcome: "completed" });
    await until(() => agent.run.current() === null, "idle");
  };
  const call = async (name: string, input: object = {}) =>
    (await agent.call("tool_call", { name, input })).result;
  const open = async (name: string) =>
    (await agent.call("domain_open", { name })).result as unknown as {
      ok: boolean;
      value: {
        tools: {
          name: string;
          inputSchema: {
            properties: Record<string, { enum?: string[] }>;
            required?: string[];
          };
        }[];
      };
    };
  return { inbox, agent, runtime, conv, turn, end, call, open, points };
}

describe("tools by mount point", () => {
  test("one tool, whose parameter is the open mount points that have it; a call goes to the one it names", async () => {
    const { plugin, data } = notes();
    const r = await rig(
      [
        point("1", ["notes"], { name: "kitchen" }),
        point("2", ["notes"], { name: "garden" }),
        point("3", ["notes"], { name: "attic", open: false }),
        point("4", [], { name: "cellar" }),
      ],
      { plugins: [plugin] },
    );
    await r.turn();
    expect(r.agent.domains()).toEqual([
      { name: "notes", tools: 2, mounts: ["kitchen", "garden"] },
    ]);
    expect(JSON.stringify(r.conv().host.opens[0]?.opening)).toContain(
      "- notes (2 tools; mount: kitchen, garden)",
    );
    const [add, mine] = (await r.open("notes")).value.tools;
    expect(add?.inputSchema.properties.mount?.enum).toEqual([
      "kitchen",
      "garden",
    ]);
    expect(add?.inputSchema.required).toEqual(["mount", "text"]);
    expect(Object.keys(mine?.inputSchema.properties ?? {})).toEqual([
      "mount",
      "own",
    ]);
    expect(
      await r.call("note_mine", { mount: "garden", own: "own" }),
    ).toMatchObject({ text: "2: own" });

    expect(
      await r.call("note_add", { mount: "garden", text: "x" }),
    ).toMatchObject({ value: { at: "2" } });
    expect(data.get("2")).toEqual(["x"]);
    expect(data.get("1")).toBeUndefined();
    for (const input of [
      { text: "x" },
      { mount: "attic", text: "x" },
      { mount: "cellar", text: "x" },
      { mount: "2", text: "x" },
    ])
      expect(await r.call("note_add", input)).toMatchObject({
        error: {
          code: "invalid_input",
          issues: [
            {
              path: "mount",
              message: expect.stringContaining("kitchen, garden"),
            },
          ],
        },
      });
    await r.agent.close();
  });

  test("they are read at every call: opened, closed, and none left", async () => {
    const { plugin } = notes();
    const r = await rig(
      [point("1", ["notes"]), point("2", ["notes"], { open: false })],
      { plugins: [plugin] },
    );
    await r.turn();
    // With one, it may be left out.
    expect((await r.open("notes")).value.tools[0]?.inputSchema).toMatchObject({
      properties: { mount: { enum: ["1"] } },
      required: ["text"],
    });
    expect(await r.call("note_add", { text: "x" })).toMatchObject({
      value: { at: "1" },
    });
    r.points[1] = point("2", ["notes"]);
    expect(await r.call("note_add", { text: "x" })).toMatchObject({
      error: { code: "invalid_input" },
    });
    expect(
      (await r.open("notes")).value.tools[0]?.inputSchema.properties.mount
        ?.enum,
    ).toEqual(["1", "2"]);
    await r.end();
    r.points.splice(0, 2, point("1", ["notes"], { open: false }));
    await r.turn();
    // A running session is told that the domain is gone.
    expect(r.agent.domains()).toEqual([]);
    expect((await r.open("notes")).ok).toBe(false);
    expect(await r.call("note_add", { mount: "1", text: "x" })).toMatchObject({
      error: { code: "not_found" },
    });
    // By another way in, too.
    expect(
      (await r.agent.call("note_add", { mount: "1", text: "x" })).result,
    ).toMatchObject({ error: { code: "denied" } });
    r.points[0] = point("1", ["notes"]);
    expect(await r.call("note_add", { text: "x" })).toMatchObject({ ok: true });
    await r.agent.close();
  });

  test("an agent that starts with none open can use them once one is", async () => {
    const { plugin } = notes();
    const r = await rig([], { plugins: [plugin] });
    await r.turn();
    expect(r.conv().tools.map((t) => t.tool.name)).toContain("domain_open");
    r.points.push(point("1", ["notes"]));
    expect(await r.call("note_add", { text: "x" })).toMatchObject({ ok: true });
    await r.agent.close();
  });

  test("a tool every session carries stays as it is; its parameter is checked at the call", async () => {
    const { plugin } = notes({ exposure: "always" });
    const r = await rig([point("1", ["notes"])], { plugins: [plugin] });
    await r.turn();
    const json = () =>
      JSON.stringify(
        r
          .conv()
          .tools.find((t) => t.tool.name === "note_add")
          ?.tool.input.json(),
      );
    const before = json();
    expect(before).toContain('"mount":{"type":"string"');
    expect(before).not.toContain("enum");
    const call = async (input: object) =>
      (await r.conv().call("note_add", input)).result;
    expect(await call({ text: "x" })).toMatchObject({ value: { at: "1" } });
    r.points.push(point("2", ["notes"]));
    expect(await call({ text: "x", mount: "2" })).toMatchObject({
      value: { at: "2" },
    });
    r.points.splice(0);
    expect(await call({ text: "x", mount: "2" })).toMatchObject({
      error: { code: "denied", details: { policy: "mounts" } },
    });
    expect(json()).toBe(before);
    await r.agent.close();
  });

  test("a plugin that is not used by mount point is as without them; the host's own tools can be", async () => {
    const { plugin } = notes();
    const seen: (string | undefined)[] = [];
    const tool = (name: string) =>
      defineTool({
        name,
        description: "Of the host.",
        input: s.object({}),
        effect: "read",
        run: (_i, c: { scope: TurnScope }) => {
          seen.push(c.scope.mount);
          return ok(null);
        },
      });
    const own: ToolSet = {
      tools: [tool("own")],
      scope: (t) => t,
      exposure: "discover",
    };
    const free = {
      ...own,
      tools: [tool("free")],
      mounts: { as: "none" as const },
    };
    const r = await rig(
      [point("1", ["host", "notes"])],
      { plugins: [plugin], tools: [own, free] },
      { plugins: ["host"], param: "place", about: "Where." },
    );
    await r.turn();
    expect((await r.open("host")).value.tools).toMatchObject([
      {
        name: "own",
        inputSchema: {
          properties: { place: { enum: ["1"], description: "Where." } },
        },
      },
      { name: "free", inputSchema: { properties: {} } },
    ]);
    await r.call("own", { place: "1" });
    await r.call("free");
    expect(seen).toEqual(["1", undefined]);
    expect(await r.call("note_add", { text: "x" })).toMatchObject({
      value: { at: "none" },
    });
    await r.agent.close();
  });

  test("a list of the host's own words is told what the parameter is called", async () => {
    const texts: string[] = [];
    for (const list of [
      domainsText(),
      (_: readonly DomainInfo[], param: string) => `they are by ${param}`,
    ]) {
      const { plugin } = notes();
      const r = await rig(
        [point("1", ["notes"])],
        { plugins: [plugin], calls: { catalog: { list } } },
        { param: "place" },
      );
      await r.turn();
      texts.push(JSON.stringify(r.conv().host.opens[0]?.opening));
      await r.agent.close();
    }
    expect(texts[0]).toContain("- notes (2 tools; place: 1)");
    expect(texts[1]).toContain("they are by place");
  });

  test("a plugin whose tools were renamed says of its own names which mount point has what", async () => {
    const { plugin } = notes({
      mounts: {
        has: (tool, mount) => tool !== "note_add" || mount === "2",
      },
    });
    const r = await rig([point("1", ["notes"]), point("2", ["notes"])], {
      plugins: [withPrefix(plugin, "x_")],
    });
    await r.turn();
    const [add] = (await r.open("notes")).value.tools;
    expect(add?.inputSchema.properties.mount?.enum).toEqual(["2"]);
    expect(await r.call("x_note_add", { text: "x" })).toMatchObject({
      value: { at: "2" },
    });
    await r.agent.close();
  });

  test("mount points that cannot be keep no agent from starting: the calls say so, until they can", async () => {
    const { plugin, data } = notes();
    const points = [point("1", ["notes"]), point("1", ["notes"])];
    const r = await rig(points, {
      plugins: [
        { name: "says", setup: () => ({ instructions: "OF A PLUGIN." }) },
        plugin,
      ],
      instructions: "OF THE HOST.",
    });
    await r.turn();
    // A session that opens meanwhile is told all the same.
    const opening = JSON.stringify(r.conv().host.opens[0]?.opening);
    expect(opening).toContain("OF THE HOST.");
    expect(opening).toContain("OF A PLUGIN.");
    expect(r.agent.domains()).toEqual([]);
    expect(await r.agent.call("note_add", { text: "x" })).toMatchObject({
      result: {
        error: { message: expect.stringContaining("have the id 1") },
      },
    });
    expect(data.size).toBe(0);
    await expect(r.agent.mountsChanged()).rejects.toThrow("have the id 1");
    points.pop();
    expect(
      (await r.agent.call("note_add", { text: "x" })).result,
    ).toMatchObject({ value: { at: "1" } });
    await r.agent.close();
  });

  test("when the tools cannot be read for new mount points, the next call tries again", async () => {
    let broken = false;
    let told = 0;
    const { plugin, data } = notes();
    const more: AgentPlugin = {
      name: "more",
      setup: (ctx) => {
        ctx.mounts?.onChange(() => void told++);
        return {
          tools: [
            {
              tools: () => {
                if (broken) throw new Error("not now");
                return [];
              },
              scope: (t: TurnScope) => t,
            },
          ],
        };
      },
    };
    const r = await rig(
      [point("1", ["notes"])],
      { plugins: [plugin, more] },
      { plugins: ["notes", "more"] },
    );
    await r.turn();
    broken = true;
    r.points.splice(0, 1, point("2", ["notes"]));
    for (const _ of [1, 2])
      expect(await r.agent.call("note_add", { text: "x" })).toMatchObject({
        result: { error: { message: "not now" } },
      });
    expect([data.size, told]).toEqual([0, 0]);
    broken = false;
    expect(r.agent.domains()).toEqual([
      { name: "notes", tools: 2, mounts: ["2"] },
    ]);
    await until(() => told === 1, "followed");
    expect(await r.call("note_add", { text: "x" })).toMatchObject({
      value: { at: "2" },
    });
    // So does one that `mountsChanged` could not take.
    broken = true;
    r.points.splice(0, 1, point("3", ["notes"]));
    await expect(r.agent.mountsChanged()).rejects.toThrow("not now");
    broken = false;
    expect(r.agent.domains()).toMatchObject([{ mounts: ["3"] }]);
    await r.agent.close();
  });

  test("a tool with a field called as the parameter is left out, its plugin's parts say why, and the others go on", async () => {
    for (const exposure of ["discover", "always"] as const) {
      const { plugin } = notes({ exposure });
      const extra: Tool<unknown>[] = [];
      const more: AgentPlugin = {
        name: "more",
        setup: (ctx) => {
          changed = async () => ctx.toolsChanged?.();
          return {
            tools: [{ tools: () => extra, scope: () => ({}), exposure }],
          };
        },
      };
      let changed = async () => {};
      const own = (name: string) =>
        defineTool({
          name: "look",
          description: "Looks.",
          input: s.object({ [name]: s.string().optional() }),
          effect: "read",
          run: () => ok(null, "looked"),
        }) as Tool<unknown>;
      extra.push(own("own"));
      const r = await rig(
        [point("1", ["notes", "more"])],
        { plugins: [plugin, more] },
        { plugins: ["notes", "more"], param: "place" },
      );
      await r.turn();
      const names = () => r.agent.plugins().find((p) => p.plugin === "more");
      const has = async () => {
        const all = await r.agent
          .call("look", {})
          .catch((e: Error) => e.message);
        return typeof all === "string" ? all : all.text;
      };
      expect(names()?.parts).toEqual([]);
      expect(await has()).toBe("looked");
      extra.splice(0, 1, own("place"));
      await changed();
      expect(names()?.parts).toMatchObject([
        {
          id: "tool:look",
          kind: "tool",
          state: "failed",
          reason: "field_clash",
          message: expect.stringContaining("a field named place"),
        },
      ]);
      expect(await has()).toBe("no tool look");
      expect((await r.agent.call("note_add", { text: "x" })).result).toEqual(
        expect.objectContaining({ ok: true }),
      );
      extra.splice(0, 1, own("own"));
      await changed();
      expect(names()?.parts).toEqual([]);
      expect(await has()).toBe("looked");
      await r.agent.close();
    }
    // The host's own has no part to say it.
    await expect(
      rig(
        [],
        {
          tools: [
            defineTool({
              name: "look",
              description: "Looks.",
              input: s.object({ mount: s.string() }),
              effect: "read",
              run: () => ok(null),
            }),
          ],
        },
        { plugins: ["host"] },
      ),
    ).rejects.toThrow("tool look: its input has a field named mount");
  });

  test("what cannot be is refused: a plugin nobody installed, two of one name", async () => {
    const { plugin } = notes();
    await expect(
      rig([], { plugins: [plugin] }, { plugins: ["nots"] }),
    ).rejects.toThrow("no plugin nots");
    const r = await rig([point("1", ["notes"])], { plugins: [plugin] });
    await r.turn();
    r.points.push(point("2", ["notes"], { name: "1" }));
    expect(await r.agent.call("note_add", { text: "x" })).toMatchObject({
      result: { error: { message: "two mount points are named 1" } },
    });
    await r.agent.close();
  });
});

describe("policies and approvals by mount point", () => {
  const ask = async (
    apply: boolean,
    points: MountPoint[] = [
      point("1", ["notes"], { name: "kitchen" }),
      point("2", ["notes"], { name: "garden" }),
    ],
    onlyThere = false,
    knows = true,
  ) => {
    const { plugin, data } = notes();
    const inbox = createInbox({ store: createMemoryStore() });
    const approvals = inboxApprove({ inbox });
    const turns: TurnScope[] = [];
    const asked: Extract<ApprovalRequest, { kind: "tool" }>[] = [];
    const facts: unknown[] = [];
    const approve = Object.assign(
      (async (q) => {
        if (q.kind === "tool") {
          turns.push(q.turn);
          asked.push(q);
        }
        return approvals.approve(q);
      }) as typeof approvals.approve,
      { applies: approvals.approve.applies },
      knows ? { knowsOnlyFor: true as const } : {},
    );
    const r = await rig(points, {
      inbox,
      plugins: [plugin],
      approve,
      calls: {
        policies: [
          {
            id: "private",
            before: (_c, _t, scope) =>
              scope.mount === "1" ? { deny: "private" } : { allow: true },
          },
          holdWhen({
            match: (t) => t.effect === "write",
            reason: "it writes",
            ...(apply ? { apply: "on_answer" as const } : {}),
            ...(onlyThere ? { onlyFor: (t: TurnScope) => t.mount } : {}),
          }),
        ],
        onEvent: (e) => {
          if (e.kind === "ended" && e.tool === "note_add") facts.push(e.facts);
        },
      },
    });
    await r.turn();
    const answer = async (choice: string) => {
      const a = (await asksIn(inbox, "chat")).find(
        (x) => x.decision.state === "open",
      );
      if (!a) throw new Error("nothing asked");
      await answerAsk(inbox, "chat", {
        ask: a.ask,
        seq: a.seq,
        by: "p",
        choice,
      });
      return a.ask;
    };
    const close = async () => {
      await r.agent.close();
      approvals.close();
    };
    return { ...r, data, turns, asked, facts, answer, close };
  };

  test("an approve that does not say it looks at `onlyFor` is asked every time", async () => {
    for (const knows of [true, false]) {
      const r = await ask(false, undefined, true, knows);
      const warned: string[] = [];
      r.agent.on((e) => {
        if (e.kind === "warn") warned.push(`${e.code}: ${e.text}`);
      });
      await r.call("note_add", { mount: "garden", text: "x" });
      expect(r.asked[0]?.onlyFor).toEqual({ id: "2", name: "garden" });
      expect(r.asked[0]?.everyTime).toBe(knows ? undefined : true);
      expect((await r.answer("allow")).options.map((o) => o.id)).toEqual(
        knows ? ["allow", "always", "deny", "stop"] : ["allow", "deny", "stop"],
      );
      // Why, and once.
      await r.call("note_add", { mount: "garden", text: "y" });
      expect(r.asked).toHaveLength(2);
      expect(warned).toEqual(
        knows
          ? []
          : [
              expect.stringMatching(
                /^approve_only_for: .*note_add.*knowsOnlyFor/,
              ),
            ],
      );
      await r.close();
    }
  });

  test("a policy and the ask see which one a call is for; an answer is for that call alone", async () => {
    const r = await ask(false);
    expect(
      await r.call("note_add", { mount: "kitchen", text: "x" }),
    ).toMatchObject({ error: { code: "denied", message: "private" } });
    const input = { mount: "garden", text: "x" };
    expect(await r.call("note_add", input)).toMatchObject({
      error: { code: "held" },
    });
    expect(r.turns.map((t) => t.mount)).toEqual(["2"]);
    expect(r.facts).toEqual([{ mount: "1" }, { mount: "2" }]);
    expect((await r.answer("allow")).title).toContain("garden");
    await r.end();
    await until(() => r.agent.run.current()?.state === "active", "woken");
    // The same words for another mount point are another call.
    r.points[1] = point("3", ["notes"], { name: "attic" });
    expect(
      await r.call("note_add", { ...input, mount: "attic" }),
    ).toMatchObject({ error: { code: "held" } });
    r.points[1] = point("2", ["notes"], { name: "garden" });
    expect(await r.call("note_add", input)).toMatchObject({ ok: true });
    await r.close();
  });

  test("a lasting grant can be for one mount point, under any name it gets", async () => {
    const r = await ask(
      false,
      [
        point("2", ["notes"], { name: "garden" }),
        point("3", ["notes"], { name: "attic" }),
      ],
      true,
    );
    const held = { error: { code: "held" } };
    expect(
      await r.call("note_add", { mount: "garden", text: "x" }),
    ).toMatchObject(held);
    expect((await r.answer("always")).options).toContainEqual({
      id: "always",
      label: "Always allow for garden",
      lasting: true,
    });
    await r.end();
    await until(() => r.agent.run.current()?.state === "active", "woken");
    // The two change names: it goes by the id.
    r.points[0] = point("2", ["notes"], { name: "attic" });
    r.points[1] = point("3", ["notes"], { name: "garden" });
    expect(
      await r.call("note_add", { mount: "attic", text: "y" }),
    ).toMatchObject({ ok: true });
    expect(
      await r.call("note_add", { mount: "garden", text: "y" }),
    ).toMatchObject(held);
    await r.close();
  });

  test("a call run on its answer is run for the mount point it was held for, closed or renamed since, and for no other", async () => {
    const r = await ask(true, [point("2", ["notes"], { name: "garden" })]);
    // Left out, as there is one.
    expect(await r.call("note_add", { text: "x" })).toMatchObject({
      error: { code: "held" },
    });
    r.points.splice(
      0,
      1,
      point("2", ["notes"], { name: "yard", open: false }),
      point("3", ["notes"], { name: "garden" }),
    );
    await r.answer("allow");
    await until(() => (r.data.get("2") ?? []).length > 0, "run");
    expect(r.data.get("2")).toEqual(["x"]);
    expect(r.data.get("3")).toBeUndefined();
    await r.close();
  });

  test("nor when it has no such mount point any more", async () => {
    const r = await ask(true, [point("2", ["notes"])]);
    await r.call("note_add", { text: "x" });
    // Another is called by what was its id.
    r.points.splice(0, 1, point("3", ["notes"], { name: "2" }));
    await r.answer("allow");
    await until(
      async () =>
        (await r.inbox.history("chat", { after: 0, limit: 50 })).some((e) =>
          e.text.includes("has been run"),
        ),
      "told",
    );
    expect([...r.data.values()].flat()).toEqual([]);
    await r.close();
  });

  test("what is kept of a call is its mount point's, whatever that is called: names that change places", async () => {
    // A yes to one is none to the other that has its name now.
    const r = await ask(false, [
      point("2", ["notes"], { name: "garden" }),
      point("3", ["notes"], { name: "attic" }),
    ]);
    const swap = () =>
      r.points.splice(
        0,
        2,
        point("2", ["notes"], { name: "attic" }),
        point("3", ["notes"], { name: "garden" }),
      );
    const call = async (mount: string) =>
      r.call("note_add", { mount, text: "x" });
    expect(await call("garden")).toMatchObject({ error: { code: "held" } });
    await r.answer("allow");
    await r.end();
    await until(() => r.agent.run.current()?.state === "active", "woken");
    swap();
    expect(await call("garden")).toMatchObject({ error: { code: "held" } });
    expect(r.data.get("3")).toBeUndefined();
    expect(await call("attic")).toMatchObject({ value: { at: "2" } });
    await r.close();

    // And a write that was done for one was not done for the other.
    const { plugin, data } = notes();
    const points = [
      point("2", ["notes"], { name: "garden" }),
      point("3", ["notes"], { name: "attic" }),
    ];
    const store = memoryKv();
    const w = await rig(points, { plugins: [plugin], store });
    await w.turn();
    const write = (mount: string) => w.call("note_add", { mount, text: "x" });
    await write("garden");
    points.splice(
      0,
      2,
      point("2", ["notes"], { name: "attic" }),
      point("3", ["notes"], { name: "garden" }),
    );
    expect(await write("attic")).toMatchObject({
      text: expect.stringContaining("already ran in this turn"),
    });
    expect(data.get("3")).toBeUndefined();
    expect(await write("garden")).toMatchObject({ value: { at: "3" } });
    expect([data.get("2"), data.get("3")]).toEqual([["x"], ["x"]]);
    // A session that opens in the turn is told by the names of now.
    const receipts = createReceipts(prefixKv(store, "kv/a/receipts/"), {
      agent: "a",
      mountName: (id) => (id === "2" ? "attic" : id),
    });
    const turn = (await receipts.read())?.turn as string;
    const [block] = await receipts
      .source(() => ({ turn }) as TurnScope)
      .blocks({ opening: {} } as never);
    expect(block?.text).toContain("note_add (attic) ");
    await w.agent.close();
  });

  test("the same write for two mount points in one turn is done for both", async () => {
    const { plugin, data } = notes();
    const r = await rig([point("1", ["notes"]), point("2", ["notes"])], {
      plugins: [plugin],
    });
    await r.turn();
    for (const mount of ["1", "2", "1"])
      expect(await r.call("note_add", { mount, text: "x" })).toMatchObject({
        ok: true,
      });
    expect([...data]).toEqual([
      ["1", ["x"]],
      ["2", ["x"]],
    ]);
    await r.agent.close();
  });
});

describe("the kit's own plugins, filed by mount point", () => {
  test("a reminder is kept with its mount point, listed by it, and says it when it is due", async () => {
    const store = memoryKv();
    const points = [
      point("1", ["reminders"], { name: "kitchen" }),
      point("2", ["reminders"], { name: "garden" }),
    ];
    const r = await rig(
      points,
      { plugins: [reminders()], store },
      { plugins: ["reminders"], param: "place" },
    );
    await r.turn();
    const call = async (name: string, input: object) =>
      (await r.agent.call(name, input)).result;
    const later = new Date(Date.now() + 60_000).toISOString();
    const soon = () => new Date(Date.now() + 30).toISOString();
    expect(
      await call("remind", { at: later, text: "water", place: "garden" }),
    ).toMatchObject({ value: { mount: "2" } });
    expect(await call("remind", { at: later, text: "free" })).toMatchObject({
      ok: true,
    });
    const all = await call("reminder_list", {});
    expect(all).toMatchObject({
      text: expect.stringContaining("(place: garden): water"),
      value: [{ mount: "2" }, { text: "free" }],
    });
    expect(await call("reminder_list", { place: "garden" })).toMatchObject({
      value: [{ text: "water" }],
    });
    // With no mount point open, what is not of one goes on.
    points.splice(0);
    const [first] = (all as unknown as { value: { id: string }[] }).value;
    expect(await call("reminder_cancel", { id: first?.id })).toMatchObject({
      ok: true,
    });
    points.push(point("2", ["reminders"], { name: "garden" }));
    await call("remind", { at: soon(), text: "now", place: "garden" });
    expect(await call("message_post", { text: "ok" })).toMatchObject({
      ok: true,
    });
    await r.end();
    await until(
      () =>
        r
          .conv()
          .sent()
          .some((x) => /now\n\s*\(place: garden\)/.test(x)),
      "due",
    );
    const entry = (await r.inbox.history("chat", { after: 0, limit: 50 })).at(
      -1,
    );
    expect(entry?.data).toMatchObject({ mount: "2" });
    await r.agent.close();
  });

  test("a task is filed under its mount point: in its record, the list, and what is told of it", async () => {
    const points = [
      point("1", ["crew"], { name: "kitchen" }),
      point("2", ["crew"], { name: "garden" }),
    ];
    const plugin = crew();
    const r = await rig(points, { plugins: [plugin] }, { plugins: ["crew"] });
    await r.turn();
    const events: unknown[] = [];
    plugin.crew().on((e) => {
      if (e.kind === "task") events.push(e.task.mount);
    });
    const call = async (name: string, input: object) =>
      (await r.agent.call(name, input)).result;
    const started = (await call("task_start", {
      title: "dig",
      brief: "dig",
      mount: "garden",
    })) as unknown as { value: { id: string; mount?: string } };
    expect(started.value.mount).toBe("2");
    await call("task_start", { title: "rest", brief: "rest" });
    expect(events).toContain("2");
    expect(await plugin.crew().get(started.value.id)).toMatchObject({
      mount: "2",
    });
    expect(await call("task_list", {})).toMatchObject({
      text: expect.stringMatching(/\(garden\) dig[\s\S]*\] rest/),
    });
    expect(await call("task_list", { mount: "garden" })).toMatchObject({
      value: [{ title: "dig" }],
    });
    expect(
      r.agent.activity().work.find((w) => w.title === "dig"),
    ).toMatchObject({ mount: "2" });
    // Whatever is open, a task there is can be stopped.
    points.splice(0);
    expect(await call("task_stop", { task: started.value.id })).toMatchObject({
      ok: true,
    });
    await r.agent.close();
  });
});
