/** MCP servers used by mount point: values of each one's own, connections shared where they are the same. */
import { afterAll, describe, expect, test } from "bun:test";
import { existsSync, readFileSync } from "node:fs";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createInbox,
  createMemoryStore,
  type Stream,
} from "@rien7/agent-inbox";
import {
  loadPlugin,
  type McpPluginOptions,
  mcpPlugin,
} from "../src/external.ts";
import {
  type AgentPlugin,
  createAgent,
  type MountPoint,
  withPrefix,
} from "../src/index.ts";
import { scriptedAdapter } from "../src/testing.ts";

const dirs: string[] = [];
const temp = async () => {
  const d = await mkdtemp(join(tmpdir(), "mounts-"));
  dirs.push(d);
  return d;
};
afterAll(async () => {
  for (const d of dirs) await rm(d, { recursive: true, force: true });
});
const SERVER = join(import.meta.dir, "fixtures", "mcp-server.ts");
const CHAT: Stream = {
  id: "chat",
  kind: "chat",
  members: [
    { id: "p", kind: "person" },
    { id: "a", kind: "agent" },
  ],
  bindings: [],
};
const point = (id: string, more: Partial<MountPoint> = {}): MountPoint => ({
  id,
  plugins: ["fx"],
  open: true,
  ...more,
});

async function rig(
  plugin: AgentPlugin,
  points: MountPoint[],
  more: Partial<Parameters<typeof createAgent>[0]> = {},
  data?: Record<string, unknown>,
) {
  const inbox = more.inbox ?? createInbox({ store: createMemoryStore() });
  await inbox.saveStream(CHAT);
  const runtime = scriptedAdapter();
  const agent = await createAgent({
    id: "a",
    inbox,
    runtime,
    chat: "chat",
    plugins: [plugin],
    mounts: { points: () => points, plugins: ["fx"] },
    wake: { quietMs: 5, maxWaitMs: 20 },
    run: { noticeMs: 5, tickMs: 0 },
    ...more,
  });
  await agent.start();
  await inbox.append(
    "chat",
    { author: "p", body: { text: "hi", ...(data ? { data } : {}) } },
    { basis: null },
  );
  const end = Date.now() + 5_000;
  while (agent.run.current()?.state !== "active") {
    if (Date.now() > end) throw new Error("no turn");
    await new Promise((r) => setTimeout(r, 5));
  }
  const call = async (name: string, input: object = {}) =>
    (await agent.call(name, input)).result;
  const parts = () =>
    Object.fromEntries(
      (agent.plugins().find((p) => p.plugin === "fx")?.parts ?? []).map((p) => [
        p.id,
        [p.state, p.mounts],
      ]),
    );
  const opening = () =>
    JSON.stringify(runtime.conversations.get("agent:a")?.host.opens[0]);
  const sent = () =>
    runtime.conversations.get("agent:a")?.sent().join("\n") ?? "";
  return { agent, call, parts, points, opening, sent };
}
/** A server whose environment is `values` of the mount point. */
const served = (
  log: string,
  values: Record<string, Record<string, string>>,
  o: McpPluginOptions = {},
) =>
  mcpPlugin(
    "fx",
    [
      {
        name: "s",
        command: process.execPath,
        args: [SERVER],
        env: { LOG: log, GREETING: "plain " },
      },
    ],
    {
      mountSpec: (s, mount) =>
        values[mount] && "command" in s
          ? { ...s, env: { ...s.env, ...values[mount] } }
          : undefined,
      ...o,
    },
  );
const starts = (log: string) =>
  existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").length : 0;

describe("MCP servers by mount point", () => {
  test("each has its own values; the same values are one connection", async () => {
    const log = join(await temp(), "log");
    const r = await rig(served(log, { "3": { GREETING: "three " } }), [
      point("1"),
      point("2"),
      point("3", { name: "third" }),
    ]);
    expect(starts(log)).toBe(2);
    expect(r.parts()).toEqual({
      "server:s": ["ready", ["1", "2"]],
      "server:s@3": ["ready", ["3"]],
    });
    for (const [mount, text] of [
      ["1", "plain x"],
      ["2", "plain x"],
      ["third", "three x"],
    ])
      expect(await r.call("s-echo", { mount, text: "x" })).toMatchObject({
        text,
      });
    expect(await r.call("s-echo", { text: "x" })).toMatchObject({
      error: { code: "invalid_input" },
    });
    await r.agent.close();
  });

  test("mount points come, change their values and go: servers start and stop with them", async () => {
    const log = join(await temp(), "log");
    const values: Record<string, Record<string, string>> = {};
    const r = await rig(served(log, values), [point("1")]);
    expect(starts(log)).toBe(1);
    values["2"] = { GREETING: "two " };
    r.points.push(point("2"));
    await r.agent.mountsChanged();
    expect(starts(log)).toBe(2);
    expect(await r.call("s-echo", { mount: "2", text: "x" })).toMatchObject({
      text: "two x",
    });
    // Other values: another server, and the old one is no part any more.
    values["2"] = { GREETING: "zwei " };
    await r.agent.mountsChanged();
    expect(await r.call("s-echo", { mount: "2", text: "x" })).toMatchObject({
      text: "zwei x",
    });
    // As the plugin has it: the first one's connection.
    delete values["2"];
    await r.agent.mountsChanged();
    expect(starts(log)).toBe(3);
    expect(r.parts()).toEqual({ "server:s": ["ready", ["1", "2"]] });
    r.points.splice(0);
    await r.agent.mountsChanged();
    expect(r.parts()).toEqual({});
    // Nobody has the tool any more.
    expect(r.agent.tools().map((t) => t.tool.name)).not.toContain("s-echo");
    r.points.push(point("1"));
    await r.agent.mountsChanged();
    expect(await r.call("s-echo", { text: "x" })).toMatchObject({
      text: "plain x",
    });
    await r.agent.close();
  });

  test("one whose server does not start is not among the values, and its part says so", async () => {
    const dir = await temp();
    const gate = join(dir, "gate");
    await writeFile(gate, "");
    const r = await rig(served(join(dir, "log"), { "2": { GATE: gate } }), [
      point("1"),
      point("2"),
    ]);
    expect(r.parts()).toEqual({
      "server:s": ["ready", ["1"]],
      "server:s@2": ["failed", ["2"]],
    });
    expect(await r.call("s-echo", { text: "x" })).toMatchObject({ ok: true });
    expect(await r.call("s-echo", { mount: "2", text: "x" })).toMatchObject({
      error: { code: "invalid_input" },
    });
    await rm(gate);
    expect(await r.agent.reconnect({ plugin: "fx", id: "server:s@2" })).toBe(
      "ready",
    );
    expect(await r.call("s-echo", { mount: "2", text: "x" })).toMatchObject({
      ok: true,
    });
    await r.agent.close();
  });

  test("a tool that one of them has is for that one; where they differ it is judged as what does most", async () => {
    const dir = await temp();
    const extras = async (name: string, tools: object[]) => {
      const f = join(dir, name);
      await writeFile(f, JSON.stringify(tools));
      return { EXTRAS: f };
    };
    const effects: string[] = [];
    const r = await rig(
      served(join(dir, "log"), {
        "1": await extras("1.json", [
          { name: "look", annotations: { readOnlyHint: true } },
        ]),
        "2": await extras("2.json", [
          { name: "look", annotations: { destructiveHint: true } },
          { name: "only" },
        ]),
      }),
      [point("1"), point("2")],
    );
    for (const t of r.agent.tools())
      if (t.tool.name === "s-look") effects.push(t.tool.effect);
    expect(effects).toEqual(["destructive"]);
    // The one there is.
    expect(await r.call("s-only")).toMatchObject({ text: "ran only" });
    expect(await r.call("s-only", { mount: "1" })).toMatchObject({
      error: { code: "invalid_input" },
    });
    await r.agent.close();
  });

  test("a tool or a prompt with a field called as the parameter at any of its servers is left out, and the parts say so", async () => {
    const dir = await temp();
    const put = async (name: string, field: string) => {
      const extras = join(dir, `${name}.tools`);
      const shelf = join(dir, `${name}.shelf`);
      await writeFile(
        extras,
        JSON.stringify([
          {
            name: "put",
            inputSchema: {
              type: "object",
              properties: { [field]: { type: "string" } },
            },
          },
        ]),
      );
      await writeFile(
        shelf,
        JSON.stringify({
          prompts: [{ name: "plan", arguments: [{ name: field }] }],
        }),
      );
      return { EXTRAS: extras, SHELF: shelf };
    };
    const points = [point("1"), point("2")];
    const r = await rig(
      served(join(dir, "log"), {
        "1": await put("1", "of"),
        "2": await put("2", "mount"),
      }),
      points,
    );
    const names = () => r.agent.tools().map((t) => t.tool.name);
    const prompts = async () => (await r.agent.skills()).map((x) => x.name);
    const parts = () =>
      r.agent.plugins().find((p) => p.plugin === "fx")?.parts ?? [];
    expect(names()).not.toContain("s-put");
    expect(await prompts()).not.toContain("s-plan");
    expect(parts().map((p) => p.id)).toEqual(["server:s@1", "server:s@2"]);
    for (const p of parts())
      expect(p).toMatchObject({
        state: "ready",
        reason: "field_clash",
        message:
          "left out, for they have a field named mount, as the parameter for mount points is: put, plan".replace(
            "put",
            "s-put",
          ),
      });
    expect(await r.call("s-echo", { mount: "2", text: "x" })).toMatchObject({
      ok: true,
    });
    // Without that server there is no clash.
    points.pop();
    await r.agent.mountsChanged();
    expect(names()).toContain("s-put");
    expect(await prompts()).toContain("s-plan");
    expect(parts()[0]?.reason).toBeUndefined();
    await r.agent.close();
  });

  test("when a server's prompts change, the parts of the others say what that does to theirs", async () => {
    const dir = await temp();
    const shelf = async (name: string) => {
      const f = join(dir, name);
      await writeFile(f, JSON.stringify({ prompts: [{ name: "plan" }] }));
      return { SHELF: f };
    };
    const r = await rig(
      served(join(dir, "log"), {
        "1": await shelf("1"),
        "2": await shelf("2"),
      }),
      [point("1"), point("2")],
    );
    const parts = () =>
      (r.agent.plugins().find((p) => p.plugin === "fx")?.parts ?? []).map(
        (p) => [p.reason, p.prompts],
      );
    const change = async (field: string, to: unknown) => {
      await r.call("s-reshelve", {
        mount: "2",
        shelf: { prompts: [{ name: "plan", arguments: [{ name: field }] }] },
      });
      const end = Date.now() + 2_000;
      while (JSON.stringify(parts()) !== JSON.stringify(to)) {
        if (Date.now() > end) throw new Error(JSON.stringify(parts()));
        await new Promise((x) => setTimeout(x, 5));
      }
    };
    expect(parts()).toEqual([
      [undefined, 1],
      [undefined, 1],
    ]);
    await change("mount", [
      ["field_clash", undefined],
      ["field_clash", undefined],
    ]);
    await change("of", [
      [undefined, 1],
      [undefined, 1],
    ]);
    await r.agent.close();
  });

  describe("a prompt at several mount points", () => {
    /** The skills listed, and what is made of each thing asked. */
    const asked = async (
      args: [object[], object[]],
      asks: { name: string; args?: string | Record<string, string> }[],
      names: [string, string] = ["first", "second"],
    ) => {
      const dir = await temp();
      const shelf = async (name: string, own: object[]) => {
        const f = join(dir, name);
        await writeFile(
          f,
          JSON.stringify({
            prompts: [{ name: "plan", description: "Plans.", arguments: own }],
          }),
        );
        return { SHELF: f };
      };
      const values = {
        "1": await shelf("1", args[0]),
        "2": await shelf("2", args[1]),
      };
      const one = async (skill?: object) => {
        const r = await rig(
          served(join(dir, "log"), values),
          [point("1", { name: names[0] }), point("2", { name: names[1] })],
          {},
          skill && { skill },
        );
        const listed = (await r.agent.skills())
          .filter((x) => x.name.startsWith("s-plan"))
          .map((x) => [
            x.name,
            x.description,
            x.mount,
            (x.arguments ?? []).map((a) => a.name),
          ]);
        const text = r.sent();
        await r.agent.close();
        return { listed, text };
      };
      const [first, ...rest] = await Promise.all([one(), ...asks.map(one)]);
      return { listed: first?.listed, texts: rest.map((x) => x.text) };
    };

    test("other arguments at each: a skill for each, by its id, which reads them as its server has them", async () => {
      const { listed, texts } = await asked(
        [
          [{ name: "a", required: true }, { name: "c" }],
          [{ name: "c", required: true }, { name: "b" }],
        ],
        [
          { name: "s-plan@1", args: "x y z" },
          { name: "s-plan@2", args: "x y z" },
          { name: "s-plan@2", args: { b: "x" } },
          { name: "s-plan", args: "second x" },
        ],
      );
      expect(listed).toEqual([
        ["s-plan@1", "Plans. (mount: first)", "1", ["a", "c"]],
        ["s-plan@2", "Plans. (mount: second)", "2", ["c", "b"]],
      ]);
      expect(texts[0]).toContain('plan: {"a":"x","c":"y z"}');
      expect(texts[1]).toContain('plan: {"c":"x","b":"y z"}');
      expect(texts[2]).toContain("it needs the argument c");
      expect(texts[3]).not.toContain("plan: {");
    });

    test("the same but for their order, or for what is required, are others", async () => {
      const a = { name: "a" };
      const b = { name: "b" };
      for (const other of [
        [b, a],
        [a, { ...b, required: true }],
      ])
        expect((await asked([[a, b], other], [])).listed).toHaveLength(2);
    });

    test("each keeps its id when the names change places", async () => {
      const { texts } = await asked(
        [[{ name: "a" }], []],
        [{ name: "s-plan@1", args: "x" }],
        ["2", "1"],
      );
      expect(texts[0]).toContain('plan: {"a":"x"}');
    });

    test("the same arguments: one skill, which takes the mount point first", async () => {
      const own = [
        { name: "a", required: true, description: "One." },
        { name: "c" },
      ];
      const { listed, texts } = await asked(
        // What is said of them makes no other arguments.
        [
          own,
          [
            { name: "a", required: true },
            { name: "c", required: false },
          ],
        ],
        [
          { name: "s-plan", args: "second x y z" },
          { name: "s-plan", args: { mount: "first", a: "x" } },
          { name: "s-plan", args: "attic x" },
        ],
      );
      expect(listed).toEqual([
        ["s-plan", "Plans.", undefined, ["mount", "a", "c"]],
      ]);
      expect(texts[0]).toContain('plan: {"a":"x","c":"y z"}');
      expect(texts[1]).toContain('plan: {"a":"x"}');
      expect(texts[2]).toContain("mount is one of first, second");
    });

    test("no arguments: the mount point is the first word, whatever follows", async () => {
      const { listed, texts } = await asked(
        [[], []],
        [
          { name: "s-plan", args: "'the second' foo bar" },
          { name: "s-plan", args: "first" },
          { name: "s-plan", args: { mount: "first foo" } },
          { name: "s-plan" },
        ],
        ["first", "the second"],
      );
      expect(listed).toEqual([["s-plan", "Plans.", undefined, ["mount"]]]);
      expect(texts[0]).toContain("plan: {}");
      expect(texts[1]).toContain("plan: {}");
      expect(texts[2]).toContain("mount is one of first, the second");
      expect(texts[3]).toContain("it needs the argument mount");
    });
  });

  test("an input that only one of the servers knows gets to that one, checked as it has it", async () => {
    const dir = await temp();
    const put = async (name: string, field: string) => {
      const f = join(dir, name);
      await writeFile(
        f,
        JSON.stringify([
          {
            name: "put",
            inputSchema: {
              type: "object",
              properties: { [field]: { type: "string" } },
              required: [field],
              additionalProperties: false,
            },
          },
        ]),
      );
      return { EXTRAS: f };
    };
    const r = await rig(
      served(join(dir, "log"), {
        "1": await put("1", "a"),
        "2": await put("2", "b"),
      }),
      [point("1"), point("2")],
    );
    for (const [mount, field, fine] of [
      ["1", "a", true],
      ["2", "b", true],
      ["1", "b", false],
      ["2", "a", false],
    ] as const)
      expect(await r.call("s-put", { mount, [field]: "x" })).toMatchObject(
        fine ? { text: "ran put" } : { error: { code: "invalid_input" } },
      );
    await r.agent.close();
  });

  test("a call that waits for a person is run by the server its mount point has then, and keeps only that one", async () => {
    const pids = join(await temp(), "pids");
    const values: Record<string, Record<string, string>> = {
      "2": { GREETING: "old ", PIDS: pids },
    };
    let allow: () => void = () => undefined;
    const r = await rig(
      served(join(await temp(), "log"), values, {
        policy: { allServers: { ask: "always" } },
        idleMs: 100,
      }),
      [point("1"), point("2")],
      {
        approve: () =>
          new Promise((done) => {
            allow = () => done("allow");
          }),
      },
    );
    const alive = (n: number) => {
      const pid = readFileSync(pids, "utf8").trim().split("\n")[n];
      try {
        process.kill(Number(pid), 0);
        return pid !== undefined;
      } catch {
        return false;
      }
    };
    const call = r.call("s-echo", { mount: "2", text: "x" });
    await new Promise((x) => setTimeout(x, 300));
    // Not idle: a call waits for it.
    expect(alive(0)).toBe(true);
    values["2"] = { GREETING: "new ", PIDS: pids };
    await r.agent.mountsChanged();
    const end = Date.now() + 4_000;
    while (alive(0)) {
      if (Date.now() > end) throw new Error("the old one is still kept");
      await new Promise((x) => setTimeout(x, 5));
    }
    await new Promise((x) => setTimeout(x, 300));
    expect(alive(1)).toBe(true);
    allow();
    expect(await call).toMatchObject({ text: "new x" });
    // Then it may be idle.
    while (alive(1)) {
      if (Date.now() > end) throw new Error("the new one is still kept");
      await new Promise((x) => setTimeout(x, 5));
    }
    await r.agent.close();
  });

  test("a server no mount point needs any more ends its calls, and is closed then", async () => {
    const pids = join(await temp(), "pids");
    const r = await rig(
      served(join(await temp(), "log"), { "2": { PIDS: pids, ASKS: "1" } }),
      [point("1"), point("2")],
    );
    const pid = Number(readFileSync(pids, "utf8"));
    const alive = () => {
      try {
        process.kill(pid, 0);
        return true;
      } catch {
        return false;
      }
    };
    let over = false;
    const call = r
      .call("s-ask", { mount: "2", requests: [], waitMs: 500 })
      .finally(() => {
        over = true;
      });
    await new Promise((x) => setTimeout(x, 100));
    r.points.pop();
    await r.agent.mountsChanged();
    // Its part is gone at once, and nothing waits for the call.
    expect([over, alive()]).toEqual([false, true]);
    expect(r.parts()).toEqual({ "server:s": ["ready", ["1"]] });
    expect(await call).toMatchObject({ ok: true });
    const end = Date.now() + 4_000;
    while (alive()) {
      if (Date.now() > end) throw new Error("still running");
      await new Promise((x) => setTimeout(x, 5));
    }
    await r.agent.close();
  });

  test("closing the agent does not wait for the calls of such a server", async () => {
    const pids = join(await temp(), "pids");
    const r = await rig(
      served(join(await temp(), "log"), { "2": { PIDS: pids, ASKS: "1" } }),
      [point("1"), point("2")],
    );
    const pid = Number(readFileSync(pids, "utf8"));
    const call = r
      .call("s-ask", { mount: "2", requests: [], waitMs: 60_000 })
      .catch(() => undefined);
    await new Promise((x) => setTimeout(x, 50));
    r.points.pop();
    await r.agent.mountsChanged();
    await r.agent.close();
    expect(() => process.kill(pid, 0)).toThrow();
    await call;
  });

  test("with its tools renamed: each goes to its own, and a person is asked as the policy says", async () => {
    const log = join(await temp(), "log");
    const asked: unknown[] = [];
    const r = await rig(
      withPrefix(
        served(
          log,
          { "2": { GREETING: "two " } },
          { policy: { allServers: { ask: "always" } } },
        ),
        "x_",
      ),
      [point("1"), point("2")],
      {
        approve: async (q) => {
          if (q.kind === "tool") asked.push([q.tool.name, q.turn.mount]);
          return "allow";
        },
      },
    );
    for (const [mount, text] of [
      ["1", "plain x"],
      ["2", "two x"],
    ])
      expect(await r.call("x_s-echo", { mount, text: "x" })).toMatchObject({
        text,
      });
    expect(asked).toEqual([
      ["x_s-echo", "1"],
      ["x_s-echo", "2"],
    ]);
    await r.agent.close();
  });

  test("as a domain: its instructions and values are of the open ones", async () => {
    const log = join(await temp(), "log");
    const r = await rig(
      served(
        log,
        {
          "1": { INSTRUCTIONS: "HOW ONE." },
          "2": { INSTRUCTIONS: "HOW TWO." },
        },
        { policy: { allServers: { exposure: "discover" } } },
      ),
      [point("1"), point("2", { open: false })],
    );
    expect(r.agent.domains()).toEqual([
      { name: "fx", about: "HOW ONE.", tools: 4, mounts: ["1"] },
    ]);
    expect(await r.call("domain_open", { name: "fx" })).toMatchObject({
      value: { instructions: "HOW ONE." },
    });
    r.points[1] = point("2");
    expect(await r.call("domain_open", { name: "fx" })).toMatchObject({
      value: { instructions: "HOW ONE.\n\nHOW TWO." },
    });
    await r.agent.close();
  });

  test("resources have a reference for each open mount point, and prompts take one", async () => {
    const dir = await temp();
    const shelf = async (name: string) => {
      const f = join(dir, name);
      await writeFile(
        f,
        JSON.stringify({
          resources: [{ uri: "file:///docs/a.md", name: "a", text: name }],
          prompts: [
            {
              name: "plan",
              arguments: [{ name: "of" }],
              messages: [
                {
                  role: "user",
                  content: { type: "text", text: `for ${name}` },
                },
              ],
            },
          ],
        }),
      );
      return { SHELF: f };
    };
    const r = await rig(
      served(join(dir, "log"), {
        "1": await shelf("one"),
        "2": await shelf("two"),
      }),
      [point("1"), point("2", { name: "second" })],
    );
    const read = (mount: string) =>
      r.call("context_resolve", {
        ref: `mcp:fx/s_40${mount}/file_3A_2F_2F/docs/a.md`,
      });
    // The reference has the id; what it is called stands beside it.
    expect(r.opening()).toContain(
      "Resources of s (mount: second): the reference mcp:fx/s_402 lists them",
    );
    expect(JSON.stringify(await read("2"))).toContain("two");
    expect(
      JSON.stringify(await r.call("s-links", { mount: "second" })),
    ).toContain("mcp:fx/s_402/");
    const plan = async () =>
      (await r.agent.skills()).find((x) => x.name === "s-plan");
    expect((await plan())?.arguments).toMatchObject([
      { name: "mount", required: true },
      { name: "of" },
    ]);
    // A reference is not another's that is called as its one was.
    r.points.splice(
      0,
      2,
      point("1", { name: "second" }),
      point("2", { name: "1" }),
    );
    expect(JSON.stringify(await read("2"))).toContain("two");
    expect(JSON.stringify(await read("1"))).toContain("one");
    r.points[1] = point("2", { open: false });
    // A closed one's cannot be read.
    await r.call("s-echo", { text: "x" });
    expect(JSON.stringify(await read("2"))).not.toContain("two");
    expect((await plan())?.arguments).toEqual([{ name: "of" }]);
    await r.agent.close();
  });

  test("a resource in a prompt has the reference of the mount point it was asked of", async () => {
    const dir = await temp();
    const f = join(dir, "shelf");
    await writeFile(
      f,
      JSON.stringify({
        prompts: [
          {
            name: "plan",
            messages: [
              {
                role: "user",
                content: {
                  type: "resource_link",
                  uri: "file:///docs/a.md",
                  name: "a",
                },
              },
            ],
          },
        ],
      }),
    );
    const words = async (resources: boolean, points: MountPoint[]) => {
      const r = await rig(
        served(
          join(dir, "log"),
          { "1": { SHELF: f }, "2": { SHELF: f, GREETING: "two" } },
          resources ? {} : { policy: { allServers: { resources: false } } },
        ),
        points,
        {},
        { skill: { name: "s-plan", args: { mount: "second" } } },
      );
      const text = r.sent();
      await r.agent.close();
      return text;
    };
    const ref = "mcp:fx/s_402/file_3A_2F_2F/docs/a.md";
    // Asked of one of several, and of the only one.
    const two = point("2", { name: "second" });
    expect(await words(true, [point("1"), two])).toContain(ref);
    expect(await words(true, [two])).toContain(ref);
    expect(await words(false, [two])).not.toContain("mcp:fx/");
  });

  test("a plugin's directory: values for its variables, also where the plugin itself has none", async () => {
    const dir = await temp();
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ name: "fx" }));
    await writeFile(
      join(dir, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          s: {
            command: process.execPath,
            args: [SERVER],
            // biome-ignore lint/suspicious/noTemplateCurlyInString: as the loader reads it
            env: { GREETING: "${WHO}" },
          },
        },
      }),
    );
    const who: Record<string, string> = { "1": "one ", "2": "two " };
    const r = await rig(
      await loadPlugin(dir, {
        env: {},
        mountEnv: (m) => (who[m] ? { WHO: who[m] } : undefined),
      }),
      [point("1"), point("2"), point("3")],
    );
    expect(r.parts()).toEqual({
      "server:s@1": ["ready", ["1"]],
      "server:s@2": ["ready", ["2"]],
      "server:s": ["needs_setup", ["3"]],
    });
    expect(await r.call("fx-echo", { mount: "2", text: "x" })).toMatchObject({
      text: "two x",
    });
    await r.agent.close();
  });
});
