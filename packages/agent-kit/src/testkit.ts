/**
 * Conformance suites. Framework-free: pass your runner's `test`.
 *
 *   kvContract((name, fn) => test(name, fn), () => sqliteKv({ db }));
 *
 * Every kit store passes it (`memoryKv`, `sqliteKv`, `pgKv`, or a host's
 * own): JSON values by key, copies out, `undefined` deletes, `update` loses
 * no write, `list` finds a prefix as it is written. `make` may be called for
 * several stores over one table: give `again` for that, and what holds
 * between callers is checked between two of them too.
 * `credentialsContract` for credential stores, `trustContract` for trust
 * stores; `skillStoreContract` for skill stores; `runtimeAdapterContract` for
 * runtime adapters.
 */

import { createInbox, createMemoryStore } from "@rien7/agent-inbox";
import { defineTool, denyNames, ok, s } from "@rien7/agent-tools";
import { createAgent } from "./agent.ts";
import type { CredentialStore, ServerCredentials } from "./credentials.ts";
import { SkillConflict, type SkillStore } from "./skills.ts";
import { prefixKv } from "./stores.ts";
import type { TrustStore } from "./trust.ts";
import type { KeyValue, RuntimeAdapter } from "./types.ts";

type Register = (name: string, fn: () => Promise<void>) => void;

function eq(actual: unknown, expected: unknown, what: string): void {
  const a = JSON.stringify(actual);
  const e = JSON.stringify(expected);
  if (a !== e) throw new Error(`${what}: expected ${e}, got ${a}`);
}

export function kvContract(
  test: Register,
  make: () => KeyValue | Promise<KeyValue>,
  options: {
    /** Another store over the table `kv` is on, as another process would have. */
    again?: (kv: KeyValue) => KeyValue | Promise<KeyValue>;
  } = {},
) {
  test("a missing key is undefined; JSON values round-trip", async () => {
    const kv = await make();
    eq(await kv.get("nope"), undefined, "missing");
    const v = {
      a: [1, 2.5, "三", { b: null }],
      t: true,
      s: "line\nbreak \u{1F600}",
    };
    await kv.put("x", v);
    eq(await kv.get("x"), v, "object");
    await kv.put("n", null);
    eq(await kv.get("n"), null, "null");
    await kv.put("z", 0);
    eq(await kv.get("z"), 0, "zero");
  });

  test("put replaces; undefined deletes; values come back as copies", async () => {
    const kv = await make();
    await kv.put("k", { n: 1 });
    await kv.put("k", { n: 2 });
    const got = (await kv.get("k")) as { n: number };
    eq(got, { n: 2 }, "replaced");
    got.n = 3;
    eq(await kv.get("k"), { n: 2 }, "a copy");
    await kv.put("k", undefined);
    eq(await kv.get("k"), undefined, "deleted");
  });

  test("prefixes keep stores apart", async () => {
    const kv = await make();
    const a = prefixKv(kv, "a/");
    const b = prefixKv(kv, "b/");
    await a.put("k", "A");
    await b.put("k", "B");
    eq(await a.get("k"), "A", "a");
    eq(await b.get("k"), "B", "b");
    eq(await kv.get("a/k"), "A", "under the prefix");
    await a.update("k", (v) => `${v}!`);
    eq(await kv.get("a/k"), "A!", "updated under the prefix");
    eq(await a.list(""), [{ key: "k", value: "A!" }], "its own keys only");
  });

  test("update: from what is there, or nothing; undefined deletes; a throw changes nothing", async () => {
    const kv = await make();
    const seen: unknown[] = [];
    const add = (v: unknown) => {
      seen.push(v);
      return { n: ((v as { n: number } | undefined)?.n ?? 0) + 1 };
    };
    eq(await kv.update("k", add), { n: 1 }, "made");
    eq(await kv.update("k", add), { n: 2 }, "changed");
    eq(seen, [undefined, { n: 1 }], "what it was given");
    eq(await kv.get("k"), { n: 2 }, "stored");
    // What it is given is a copy, and what it returns too.
    const back = (await kv.update("k", (v) => v)) as { n: number };
    back.n = 9;
    eq(await kv.get("k"), { n: 2 }, "a copy");
    let threw = "";
    await kv
      .update("k", (v) => {
        (v as { n: number }).n = 7;
        throw new Error("no");
      })
      .catch((e: Error) => {
        threw = e.message;
      });
    eq(threw, "no", "the error comes out");
    eq(await kv.get("k"), { n: 2 }, "unchanged");
    let refused = false;
    await kv
      .update("k", async () => 1)
      .catch(() => {
        refused = true;
      });
    eq(refused, true, "a promise is refused");
    eq(await kv.get("k"), { n: 2 }, "still unchanged");
    eq(await kv.update("k", () => undefined), undefined, "deleted");
    eq(await kv.get("k"), undefined, "gone");
    eq(await kv.update("k", (v) => v), undefined, "nothing made of nothing");
    eq(await kv.list("k"), [], "no key left");
  });

  test("update: every one of many at once counts, beside other keys and deletes", async () => {
    const kv = await make();
    const stores = [kv, ...(options.again ? [await options.again(kv)] : [])];
    const each = 25;
    const count = (v: unknown) => ((v as number | undefined) ?? 0) + 1;
    await Promise.all(
      stores.flatMap((s, at) =>
        Array.from({ length: each }, (_, i) => [
          s.update("list", (v) => [
            ...((v as string[] | undefined) ?? []),
            `${at}.${i}`,
          ]),
          s.update("count", count),
          s.put(`own/${at}.${i}`, i),
        ]).flat(),
      ),
    );
    const all = each * stores.length;
    const list = (await kv.get("list")) as string[];
    eq(new Set(list).size, all, "all are in");
    eq(list.length, all, "each once");
    eq(await kv.get("count"), all, "counted");
    eq((await kv.list("own/")).length, all, "the others too");
    // Takers of one thing: one gets it.
    await kv.put("one", true);
    let got = 0;
    await Promise.all(
      Array.from({ length: 10 }, async (_, i) => {
        let mine = false;
        await (stores[i % stores.length] as KeyValue).update("one", (v) => {
          mine = v !== undefined;
          return undefined;
        });
        if (mine) got++;
      }),
    );
    eq(got, 1, "taken once");
  });

  test("list: the keys that start with a prefix, as it is written", async () => {
    const kv = await make();
    const keys = [
      "a",
      "a/",
      "a/1",
      "a/2",
      "a/%",
      "a/%25",
      "a/_x",
      "a/xx",
      "a/\\",
      "a/\\y",
      "a/\u{10FFFF}",
      "a/\u{10FFFF}z",
      "a/\uD7FF",
      "a/\uD7FFq",
      "a/\uE000",
      "a/中文",
      "A/1",
      "a0",
      "b/1",
    ];
    for (const k of keys) await kv.put(k, { k });
    for (const prefix of [
      "",
      "a",
      "a/",
      "a/%",
      "a/_",
      "a/\\",
      "a/\u{10FFFF}",
      "\u{10FFFF}",
      "a/\uD7FF",
      "a/中",
      "A",
      "nope",
      "'; --",
    ]) {
      const got = await kv.list(prefix);
      eq(
        got.map((x) => x.key).sort(),
        keys.filter((k) => k.startsWith(prefix)).sort(),
        `under ${JSON.stringify(prefix)}`,
      );
      for (const x of got) eq(x.value, { k: x.key }, "its value");
    }
  });
}

/**
 * For credential stores (`memoryCredentials`, or a host's own):
 *
 *   credentialsContract((name, fn) => test(name, fn), () => myCredentials(db));
 */
export function credentialsContract(
  test: Register,
  make: () => CredentialStore | Promise<CredentialStore>,
) {
  const url = "https://tools.example/mcp";
  const login = (accessToken: string): ServerCredentials => ({
    issuer: "https://login.example/",
    client: { id: "c", secret: "s", method: "client_secret_basic" },
    resource: url,
    accessToken,
    refreshToken: `refresh-${accessToken}`,
    expiresAt: 1_700_000_000_000,
    scope: "read write",
  });
  /** By content: a store may order the fields as it likes. */
  const same = (
    actual: ServerCredentials | undefined,
    expected: ServerCredentials,
    what: string,
  ) => {
    const flat = (c: ServerCredentials | undefined) =>
      c && [
        c.issuer,
        c.client.id,
        c.client.secret,
        c.client.method,
        c.resource,
        c.accessToken,
        c.refreshToken,
        c.expiresAt,
        c.scope,
      ];
    eq(flat(actual), flat(expected), what);
  };

  test("credentials: none is undefined; a login comes back whole, with nothing added", async () => {
    const store = await make();
    eq(await store.get(url), undefined, "none");
    await store.put(url, login("a"));
    same(await store.get(url), login("a"), "read back");
    const least = {
      issuer: "https://login.example/",
      client: { id: "c" },
      resource: url,
      accessToken: "b",
    };
    await store.put(url, least);
    same(await store.get(url), least, "put replaces the whole of it");
  });

  test("credentials: what is read is a copy, and the latest that was written", async () => {
    const store = await make();
    await store.put(url, login("a"));
    const got = (await store.get(url)) as ServerCredentials;
    got.accessToken = "changed";
    got.client.id = "changed";
    same(await store.get(url), login("a"), "a copy");
    for (const n of ["b", "c", "d"]) {
      await store.put(url, login(n));
      same(await store.get(url), login(n), "written once put resolves");
    }
  });

  test("credentials: each URL has its own; delete is of one, and of none is fine", async () => {
    const store = await make();
    const other = `${url}/other?x=1`;
    await store.delete(url);
    await store.put(url, login("a"));
    await store.put(other, login("b"));
    await store.delete(url);
    eq(await store.get(url), undefined, "deleted");
    same(await store.get(other), login("b"), "the other stays");
  });
}

/**
 * For trust stores (`memoryTrust`, or a host's own):
 *
 *   trustContract((name, fn) => test(name, fn), () => myTrust(db));
 */
export function trustContract(
  test: Register,
  make: () => TrustStore | Promise<TrustStore>,
) {
  const [one, two] = ["1".repeat(64), "2".repeat(64)] as const;
  const flat = (r: { by: string; at: number } | undefined) => r && [r.by, r.at];

  test("trust: none is undefined; an approval comes back with who and when; put replaces", async () => {
    const store = await make();
    eq(await store.get(one), undefined, "none");
    await store.put(one, { by: "p", at: 1_700_000_000_000 });
    eq(flat(await store.get(one)), ["p", 1_700_000_000_000], "read back");
    await store.put(one, { by: "q", at: 1_700_000_000_001 });
    eq(flat(await store.get(one)), ["q", 1_700_000_000_001], "replaced");
  });

  test("trust: revoke is of one hash, and holds once it resolves; of none is fine", async () => {
    const store = await make();
    await store.revoke(one);
    await store.put(one, { by: "p", at: 1 });
    await store.put(two, { by: "p", at: 2 });
    await store.revoke(one);
    eq(await store.get(one), undefined, "revoked");
    eq(flat(await store.get(two)), ["p", 2], "the other stays");
    await store.put(one, { by: "p", at: 3 });
    eq(flat(await store.get(one)), ["p", 3], "approved again");
  });
}

/**
 * For writable skill stores (`kvSkills` over any kv, or a host's own):
 *
 *   skillStoreContract((name, fn) => test(name, fn), () => kvSkills(sqliteKv({ db })));
 */
export function skillStoreContract(
  test: Register,
  make: () => SkillStore | Promise<SkillStore>,
) {
  const skill = (name: string, body = "Do it.") => ({
    name,
    description: `When ${name} is asked for.`,
    body,
  });

  test("skills: put, list, read back, with text and byte files", async () => {
    const store = await make();
    eq(await store.list(), [], "empty");
    eq(await store.read("nope"), null, "missing");
    const bytes = new Uint8Array([0, 1, 2, 250]);
    const m = await store.put({
      ...skill("make-report"),
      files: { "templates/a.md": "# A", "tool.bin": bytes },
    });
    eq(m.name, "make-report", "meta name");
    eq(
      (await store.list()).map((x) => x.name),
      ["make-report"],
      "listed",
    );
    const d = await store.read("make-report");
    eq(d?.body, "Do it.", "body");
    eq(d?.files?.["templates/a.md"], "# A", "text file");
    eq(
      [...((d?.files?.["tool.bin"] as Uint8Array) ?? [])],
      [0, 1, 2, 250],
      "bytes",
    );
    eq(d?.hash, m.hash, "hash");
  });

  test("skills: the other frontmatter keys are kept, and their terms listed", async () => {
    const store = await make();
    const frontmatter =
      "license: MIT\ndisable-model-invocation: true\nallowed-tools: [a, b]";
    const m = await store.put({ ...skill("x"), frontmatter });
    eq([m.invocation, m.allowedTools], ["user", ["a", "b"]], "terms");
    eq(await store.list(), [m], "listed with them");
    const d = await store.read("x");
    eq(d?.frontmatter, frontmatter, "as written");
    eq([d?.invocation, d?.hash], ["user", m.hash], "read with them");
  });

  test("skills: the hash follows content; base guards edits; remove", async () => {
    const store = await make();
    const a = await store.put(skill("a"));
    const same = await store.put(skill("a"));
    eq(same.hash, a.hash, "same content, same hash");
    const b = await store.put(skill("a", "Do it better."), { base: a.hash });
    if (b.hash === a.hash) throw new Error("the hash did not change");
    let conflict = false;
    try {
      await store.put(skill("a", "stale"), { base: a.hash });
    } catch (e) {
      conflict = e instanceof SkillConflict;
    }
    if (!conflict) throw new Error("a stale base was taken");
    let exists = false;
    try {
      await store.put(skill("a"), { base: null });
    } catch (e) {
      exists = e instanceof SkillConflict;
    }
    if (!exists) throw new Error("base null took an existing skill");
    await store.put(skill("b"));
    await store.remove("a");
    eq(
      (await store.list()).map((x) => x.name),
      ["b"],
      "removed",
    );
    eq(await store.read("a"), null, "gone");
  });

  test("skills: a bad skill is refused", async () => {
    const store = await make();
    for (const bad of [
      skill("Not Kebab"),
      { ...skill("x"), description: "" },
      { ...skill("y"), files: { "../escape": "x" } },
    ]) {
      let refused = false;
      try {
        await store.put(bad);
      } catch {
        refused = true;
      }
      if (!refused) throw new Error(`took ${JSON.stringify(bad.name)}`);
    }
    eq(await store.list(), [], "nothing written");
  });
}

/**
 * What a runtime adapter's contract needs: the adapter, over a model that
 * runs until aborted when the turn's text has "wait" and answers otherwise,
 * and a way to call a tool as that runtime's model would (through what the
 * adapter gave the runtime: an MCP server, in-process tools…).
 */
export interface RuntimeAdapterFixture {
  adapter: RuntimeAdapter;
  callTool(
    conversation: string,
    name: string,
    input: Record<string, unknown>,
  ): Promise<{ text: string; isError: boolean }>;
  close?(): Promise<void>;
}

const waitFor = async (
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

/** An agent on the fixture's adapter, in a chat with a person. */
async function adapterRig(
  f: RuntimeAdapterFixture,
  extra: Partial<Parameters<typeof createAgent>[0]> = {},
) {
  const inbox = createInbox({ store: createMemoryStore() });
  await inbox.saveStream({
    id: "chat",
    kind: "chat",
    members: [
      { id: "p", kind: "person" },
      { id: "a", kind: "agent" },
    ],
    bindings: [],
  });
  const agent = await createAgent({
    id: "a",
    inbox,
    runtime: f.adapter,
    chat: "chat",
    turnPolicies: [],
    wake: { quietMs: 5, maxWaitMs: 20 },
    run: { noticeMs: 5, tickMs: 0 },
    ...extra,
  });
  await agent.start();
  const say = (text: string) =>
    inbox.append("chat", { author: "p", body: { text } }, { basis: null });
  return { inbox, agent, say };
}

export function runtimeAdapterContract(
  test: Register,
  make: () => Promise<RuntimeAdapterFixture>,
) {
  test("a message runs a turn to its end", async () => {
    const f = await make();
    const r = await adapterRig(f);
    try {
      const ends: string[] = [];
      r.agent.run.on((e) => {
        if (e.kind === "turn_ended") ends.push(e.end.outcome);
      });
      await r.say("hello");
      await waitFor(() => ends.length === 1, "turn ended");
      eq(ends, ["completed"], "outcome");
      await waitFor(() => r.agent.run.current() === null, "idle");
    } finally {
      await r.agent.close();
      await f.close?.();
    }
  });

  test("the kit's tools reach the runtime and run through the kit's policies; a stop ends the turn", async () => {
    const f = await make();
    let ran = 0;
    const probe = defineTool({
      name: "probe",
      description: "Answers with its text.",
      input: s.object({ text: s.string() }),
      effect: "read",
      run: ({ text }) => {
        ran++;
        return ok({ text }, `probe:${text}`);
      },
    });
    const blocked = defineTool({
      name: "blocked",
      description: "Never allowed here.",
      input: s.object({}),
      effect: "write",
      run: () => {
        ran += 100;
        return ok(null);
      },
    });
    const r = await adapterRig(f, {
      tools: [probe, blocked],
      calls: {
        policies: [denyNames([{ match: /^blocked$/, reason: "not here" }])],
      },
    });
    try {
      await r.say("wait");
      await waitFor(() => r.agent.run.current()?.state === "active", "turn");
      const c = r.agent.conversation;
      const okCall = await f.callTool(c, "probe", { text: "x" });
      eq(
        [okCall.isError, okCall.text.includes("probe:x")],
        [false, true],
        "probe",
      );
      const denied = await f.callTool(c, "blocked", {});
      eq(denied.isError, true, "blocked is refused");
      const bad = await f.callTool(c, "probe", {});
      eq(bad.isError, true, "invalid input is refused");
      eq(ran, 1, "only the allowed call ran");
      await r.agent.run.stop();
      await waitFor(() => r.agent.run.current() === null, "stopped");
    } finally {
      await r.agent.close();
      await f.close?.();
    }
  });

  test("a turn after the opening changed ends too: the driver follows the session that has the new one", async () => {
    const f = await make();
    let text = "one";
    let refreshes = false;
    const { adapter } = f;
    const r = await adapterRig(f, {
      runtime: {
        ...(adapter.carries ? { carries: adapter.carries } : {}),
        attach: async (...of) => {
          const attached = await adapter.attach(...of);
          refreshes =
            attached.host.resume !== undefined &&
            attached.host.surface.opening?.refresh === "immediate";
          return attached;
        },
      },
      // Any change of the stable context calls for the runtime's remedy.
      context: { limits: { drift: 1 } },
      plugins: [
        {
          name: "changing",
          setup: () => ({
            sources: [
              {
                id: "changing",
                blocks: async () => [
                  {
                    id: "changing",
                    source: "changing",
                    delivery: "stable" as const,
                    text,
                    priority: 1,
                  },
                ],
              },
            ],
          }),
        },
      ],
    });
    try {
      let ended = 0;
      r.agent.run.on((e) => {
        if (e.kind === "turn_ended") ended++;
      });
      const turn = async (n: number) => {
        await r.say(`hello ${n}`);
        await waitFor(() => ended === n, `turn ${n} ended`);
        await waitFor(() => r.agent.run.current() === null, "idle");
      };
      await turn(1);
      const session = await r.agent.engine.session(r.agent.conversation);
      text = "two";
      // It is told of the change, and the session is refreshed or replaced as it ends.
      await turn(2);
      await waitFor(async () => {
        const l = await r.agent.engine.ledger(r.agent.conversation);
        return [...(l?.opening.active.values() ?? [])].includes("two");
      }, "the new opening");
      await turn(3);
      if (refreshes)
        eq(
          await r.agent.engine.session(r.agent.conversation),
          session,
          "a refresh keeps the session",
        );
    } finally {
      await r.agent.close();
      await f.close?.();
    }
  });

  test("what the adapter does not carry fails assembly", async () => {
    const f = await make();
    try {
      const carries = f.adapter.carries ?? {};
      const wants = [
        ...(carries.mcp ? [] : [{ mcp: [{ name: "x", command: "x" }] }]),
        ...(carries.deny ? [] : [{ deny: ["X"] }]),
      ];
      for (const w of wants) {
        let failed = false;
        try {
          const r = await adapterRig(f, w);
          await r.agent.close();
        } catch {
          failed = true;
        }
        eq(failed, true, `assembly with ${Object.keys(w)[0]}`);
      }
    } finally {
      await f.close?.();
    }
  });
}
