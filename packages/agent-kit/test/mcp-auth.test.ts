import { afterEach, describe, expect, test } from "bun:test";
import { mkdtempSync } from "node:fs";
import { mkdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  createInbox,
  createMemoryStore,
  type Stream,
} from "@rien7/agent-inbox";
import { createTelemetry, kvBlobs, memorySink } from "@rien7/agent-telemetry";
import type { CallOutcome } from "@rien7/agent-tools";
import {
  loadPlugin,
  type McpPluginOptions,
  mcpPlugin,
  mcpPool,
} from "../src/external.ts";
import {
  type Agent,
  type AgentEvent,
  type AgentOptions,
  type AgentPlugin,
  type CredentialStore,
  createAgent,
  LoginError,
  type McpServerSpec,
  memoryCredentials,
  memoryKv,
  type ServerCredentials,
  ServerFetchError,
} from "../src/index.ts";
import { journal } from "../src/plugins/journal.ts";
import { scriptedAdapter } from "../src/testing.ts";
import { credentialsContract } from "../src/testkit.ts";
import { type OAuthServerOptions, oauthServer } from "./fixtures/oauth-server";

const CHAT: Stream = {
  id: "chat",
  kind: "chat",
  members: [
    { id: "p", kind: "person" },
    { id: "a", kind: "agent" },
  ],
  bindings: [],
};
const until = async (cond: () => boolean, what: string, ms = 4_000) => {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error(`timed out: ${what}`);
    await new Promise((r) => setTimeout(r, 5));
  }
};

/** What a test opened, closed whatever became of it. */
const opened: (() => Promise<unknown> | unknown)[] = [];
afterEach(async () => {
  for (const close of opened.splice(0).reverse()) await close();
});

const oauth = (o?: OAuthServerOptions) => {
  const f = oauthServer(o);
  opened.push(f.stop);
  return f;
};
const REF = { plugin: "m", id: "server:g" };

/** An agent in a turn with the server `g`, and all it said of itself. */
async function agentWith(
  spec: Partial<McpServerSpec> & { url: string },
  o: McpPluginOptions & { now?: () => number } = {},
  more: Partial<AgentOptions> & { beside?: AgentPlugin[] } = {},
) {
  const { now, ...options } = o;
  const { beside = [], ...rest } = more;
  const inbox = createInbox({ store: createMemoryStore() });
  await inbox.saveStream(CHAT);
  const plugin = mcpPlugin("m", [{ name: "g", ...spec }], options);
  const agent = await createAgent({
    id: "a",
    inbox,
    runtime: scriptedAdapter(),
    chat: "chat",
    plugins: [
      // The plugin's clock alone: the run's own goes on.
      now
        ? {
            ...plugin,
            setup: (ctx) =>
              plugin.setup({ ...ctx, now: () => new Date(now()) }),
          }
        : plugin,
      ...beside,
    ],
    wake: { quietMs: 5, maxWaitMs: 20 },
    run: { noticeMs: 5, tickMs: 0 },
    ...rest,
  });
  opened.push(() => agent.close());
  const events: AgentEvent[] = [];
  agent.on((e) => events.push(e));
  await agent.start();
  await inbox.append(
    "chat",
    { author: "p", body: { text: "hi" } },
    { basis: null },
  );
  await until(() => agent.run.current()?.state === "active", "turn");
  // Calls with one input in one turn are one call: each has its own.
  let n = 0;
  return Object.assign(agent, {
    events,
    ask: (tool = "do") => agent.call(`g-${tool}`, { n: n++ }),
  });
}
const part = (agent: Agent) =>
  agent.plugins()[0]?.parts.find((p) => p.id === REF.id);
const errorOf = (o: CallOutcome) => (o.result.ok ? null : o.result.error);
const NEEDS_LOGIN = {
  code: "unavailable",
  retry: "later",
  details: { delivery: "not_sent", reason: "needs_login" },
};
const problem = async (p: Promise<unknown>) => {
  try {
    await p;
  } catch (e) {
    if (e instanceof LoginError || e instanceof ServerFetchError)
      return e.reason;
    throw e;
  }
  return null;
};
/** A person logs in through this agent. */
async function logIn(agent: Agent, f: ReturnType<typeof oauthServer>) {
  const { url, state } = await agent.login(REF);
  await agent.completeLogin(state, f.approve(url));
}
const stored = async (s: CredentialStore, url: string) =>
  (await s.get(url)) as ServerCredentials;

describe("the credential store contract: memoryCredentials", () => {
  credentialsContract((name, fn) => test(name, fn), memoryCredentials);
});

describe("a server that wants a login", () => {
  test("is `needs_login`; a person's login with the pasted address brings its tools", async () => {
    const f = oauth();
    const credentials = memoryCredentials();
    const agent = await agentWith({ url: f.url }, { credentials });
    expect(part(agent)).toMatchObject({
      state: "needs_login",
      loginable: true,
    });
    expect(part(agent)?.reason).toBeUndefined();
    // It asked; it registered nothing and began nothing.
    expect(f.registrations()).toBe(0);
    expect(f.log).toEqual([]);

    const login = await agent.login(REF);
    expect(Object.keys(login).sort()).toEqual(["expiresAt", "state", "url"]);
    expect(login.expiresAt - Date.now()).toBeGreaterThan(9 * 60_000);
    const q = new URL(login.url).searchParams;
    expect(q.get("code_challenge_method")).toBe("S256");
    expect(q.get("resource")).toBe(f.url);
    expect(q.get("scope")).toBe("use");
    expect(q.get("redirect_uri")).toBe("http://127.0.0.1/callback");
    expect(f.registrations()).toBe(1);

    await agent.completeLogin(login.state, ` ${f.approve(login.url)}\n`);
    expect(part(agent)).toMatchObject({ state: "ready", tools: 4 });
    expect((await agent.ask()).text).toBe("done");
    expect([...credentials.data.keys()]).toEqual([f.url]);
    expect(await stored(credentials, f.url)).toMatchObject({
      issuer: f.issuer,
      resource: f.url,
      client: { id: "client-1" },
      scope: "use",
    });
    // It is over: once.
    expect(await problem(agent.completeLogin(login.state, "x"))).toBe(
      "not_found",
    );
  });

  test("one whose tools are known fails its calls, without asking again, until the login; then the next call connects", async () => {
    const f = oauth();
    const cache = memoryKv();
    const credentials = memoryCredentials();
    const first = await agentWith({ url: f.url }, { credentials, cache });
    await logIn(first, f);
    await first.logout(REF);

    const agent = await agentWith({ url: f.url }, { credentials, cache });
    expect(part(agent)).toMatchObject({ state: "idle", tools: 4 });
    const asked = f.asked.length;
    const failed = errorOf(await agent.ask());
    expect(failed).toMatchObject(NEEDS_LOGIN);
    expect(failed?.message).toContain("log in through the host");
    expect(part(agent)).toMatchObject({ state: "needs_login", tools: 4 });
    expect(errorOf(await agent.ask())).toMatchObject(NEEDS_LOGIN);
    expect(f.asked.length).toBe(asked + 1);
    expect(await agent.reconnect(REF)).toBe("failed");
    expect(part(agent)?.state).toBe("needs_login");

    const { url, state } = await agent.login(REF);
    // The code alone will do.
    const code = new URL(f.approve(url)).searchParams.get("code") as string;
    await agent.completeLogin(state, code);
    expect(part(agent)).toMatchObject({ state: "idle" });
    expect((await agent.ask()).text).toBe("done");
    expect(part(agent)).toMatchObject({ state: "ready", tools: 4 });
  });

  test("one login serves every agent with the store; one made in another process is found by the next call", async () => {
    const f = oauth();
    const credentials = memoryCredentials();
    const one = await agentWith({ url: f.url }, { credentials });
    const two = await agentWith({ url: `${f.url}#x` }, { credentials });
    // The same place, by another object: as another process has it.
    const elsewhere = await agentWith(
      { url: f.url },
      { credentials: { ...credentials } },
    );
    await logIn(one, f);
    await until(() => part(two)?.state === "ready", "the other agent");
    expect((await two.ask()).text).toBe("done");
    expect(part(elsewhere)?.state).toBe("needs_login");
    expect(await elsewhere.reconnect(REF)).toBe("ready");

    await credentials.delete(f.url);
    expect(errorOf(await elsewhere.ask())).toMatchObject(NEEDS_LOGIN);
    await logIn(one, f);
    expect((await elsewhere.ask()).text).toBe("done");
  });

  test("without a store it is said all the same, and nobody can log in", async () => {
    const f = oauth();
    const agent = await agentWith({ url: f.url });
    expect(part(agent)?.state).toBe("needs_login");
    expect(part(agent)?.loginable).toBeUndefined();
    expect(await problem(agent.login(REF))).toBe("not_found");
    expect(await problem(agent.logout(REF))).toBe("not_found");
  });

  test("a call that needs more than the login allows asks for that; the others go on", async () => {
    const f = oauth();
    const credentials = memoryCredentials();
    const agent = await agentWith({ url: f.url }, { credentials });
    await logIn(agent, f);
    const failed = errorOf(await agent.ask("admin"));
    expect(failed).toMatchObject(NEEDS_LOGIN);
    expect(failed?.message).toContain("admin");
    expect(part(agent)?.state).toBe("needs_login");
    expect((await agent.ask()).text).toBe("done");

    const { url, state } = await agent.login(REF);
    expect(new URL(url).searchParams.get("scope")).toBe("use admin");
    await agent.completeLogin(state, f.approve(url));
    expect((await agent.ask("admin")).text).toBe("done");
    expect(part(agent)?.state).toBe("ready");
  });
});

describe("a 401 that is no call for a login", () => {
  const failed = { state: "failed", reason: "connect_failed" };

  test("`auth: false`, in the spec or the policy: a failure like any other", async () => {
    const f = oauth();
    const credentials = memoryCredentials();
    for (const agent of [
      await agentWith({ url: f.url, auth: false }, { credentials }),
      await agentWith(
        { url: f.url },
        { credentials, policy: [{ servers: { g: { auth: false } } }, {}] },
      ),
      // Nor does one that is given its authorization have another.
      await agentWith(
        { url: f.url, headers: { Authorization: "Bearer given-by-hand" } },
        { credentials },
      ),
    ]) {
      expect(part(agent)).toMatchObject(failed);
      expect(part(agent)?.loginable).toBeUndefined();
      expect(JSON.stringify(agent.plugins())).not.toContain("given-by-hand");
      expect(await problem(agent.login(REF))).toBe("not_found");
    }
  });

  test("no challenge, or nothing behind it: a failure, and no login is offered", async () => {
    for (const challenge of ["bare", "unfounded"] as const) {
      const f = oauth({ challenge });
      const agent = await agentWith(
        { url: f.url },
        { credentials: memoryCredentials() },
      );
      expect(part(agent)).toMatchObject(failed);
      expect(await problem(agent.login(REF))).toBe("not_offered");
      expect(f.registrations()).toBe(0);
    }
  });

  test("a server that names another as what its tokens are for gets none", async () => {
    const f = oauth({ resource: "https://other.example/mcp" });
    const agent = await agentWith(
      { url: f.url },
      { credentials: memoryCredentials() },
    );
    expect(part(agent)).toMatchObject(failed);
    expect(await problem(agent.login(REF))).toBe("not_offered");
  });
});

describe("a login", () => {
  test("is over after its time, and takes only its own answer", async () => {
    let now = 1_000_000;
    const f = oauth();
    const credentials = memoryCredentials();
    const inbox = createInbox({ store: createMemoryStore() });
    await inbox.saveStream(CHAT);
    const agent = await createAgent({
      id: "a",
      inbox,
      runtime: scriptedAdapter(),
      now: () => new Date(now),
      plugins: [
        mcpPlugin("m", [{ name: "g", url: f.url }], {
          credentials,
          login: { loginMs: 1_000, redirectUrl: "https://host.example/back" },
        }),
      ],
    });
    opened.push(() => agent.close());
    const late = await agent.login(REF);
    expect(late.expiresAt).toBe(now + 1_000);
    expect(new URL(late.url).searchParams.get("redirect_uri")).toBe(
      "https://host.example/back",
    );
    const answer = f.approve(late.url);
    now += 1_000;
    expect(await problem(agent.completeLogin(late.state, answer))).toBe(
      "expired",
    );
    expect(credentials.data.size).toBe(0);

    const one = await agent.login(REF, { redirectUrl: "http://127.0.0.1:1/x" });
    const two = await agent.login(REF);
    const [a, b] = [f.approve(one.url), f.approve(two.url)];
    expect(a).toStartWith("http://127.0.0.1:1/x?");
    for (const wrong of [
      b,
      a.replace(/&state=.*/, ""),
      `${a}&iss=https%3A%2F%2Fother.example`,
      " ",
    ])
      expect(await problem(agent.completeLogin(one.state, wrong))).toBe(
        "mismatch",
      );
    expect(await problem(agent.completeLogin("nope", a))).toBe("not_found");
    // It goes on all the same.
    await agent.completeLogin(one.state, a);
    expect(credentials.data.size).toBe(1);
    // A person who says no.
    expect(
      await problem(
        agent.completeLogin(
          two.state,
          `https://host.example/back?error=access_denied&state=${two.state}`,
        ),
      ),
    ).toBe("refused");
    expect(await problem(agent.completeLogin(two.state, b))).toBe("not_found");
  });

  test("with a client registered beforehand, the host's over the plugin's; without one where none can be", async () => {
    const f = oauth({ clients: { known: "client-secret-1", spec: "other" } });
    const credentials = memoryCredentials();
    const none = await agentWith({ url: f.url }, { credentials });
    expect(await problem(none.login(REF))).toBe("no_client");
    const agent = await agentWith(
      {
        url: f.url,
        oauth: { clientId: "spec", clientSecret: "other", scopes: ["a", "b"] },
      },
      {
        credentials,
        login: {
          client: (s) =>
            s.url === f.url
              ? { clientId: "known", clientSecret: "client-secret-1" }
              : undefined,
        },
      },
    );
    const { url, state } = await agent.login(REF);
    const q = new URL(url).searchParams;
    expect([q.get("client_id"), q.get("scope")]).toEqual(["known", "a b"]);
    expect(url).not.toContain("client-secret-1");
    await agent.completeLogin(state, f.approve(url));
    expect(f.registrations()).toBe(0);
    // Refreshed as the same client.
    f.endAccess();
    expect((await agent.ask()).text).toBe("done");
    expect(f.refreshes()).toBe(1);
  });

  test("the store that will not write fails it; it can be completed again", async () => {
    const f = oauth();
    const inner = memoryCredentials();
    let broken = true;
    const credentials: CredentialStore = {
      ...inner,
      put: async (...a) => {
        if (broken) throw new Error("read-only");
        await inner.put(...a);
      },
    };
    const agent = await agentWith({ url: f.url }, { credentials });
    const { url, state } = await agent.login(REF);
    const answer = f.approve(url);
    expect(await problem(agent.completeLogin(state, answer))).toBe("failed");
    broken = false;
    await agent.completeLogin(state, answer);
    expect((await agent.ask()).text).toBe("done");
  });

  test("is not a plugin's to begin, nor its tools': a worker's goes through the agent the host has", async () => {
    const f = oauth();
    const credentials = memoryCredentials();
    let worker: Agent | undefined;
    let given: string[] = [];
    const lead = await agentWith({ url: f.url }, undefined, {
      plugins: [
        {
          name: "boss",
          async setup(ctx) {
            given = Object.keys(ctx);
            worker = await ctx.spawn({
              id: "w",
              plugins: [
                mcpPlugin("m", [{ name: "g", url: f.url }], { credentials }),
              ],
            });
            return {};
          },
        },
      ],
    });
    const w = worker as Agent;
    opened.push(() => w.close());
    expect(given.filter((k) => /log|auth|credential/i.test(k))).toEqual([]);
    expect(await problem(w.login(REF))).toBe("host_only");
    expect(await problem(w.completeLogin("s", "c"))).toBe("host_only");
    expect(await problem(w.logout(REF))).toBe("host_only");
    expect(await problem(w.serverFetch(REF)("/api/me"))).toBe("host_only");
    expect(f.registrations()).toBe(0);

    expect(await problem(lead.login(REF))).toBe("not_found");
    const { url, state } = await lead.login(REF, { agent: "w" });
    await lead.completeLogin(state, f.approve(url));
    expect(part(w)).toMatchObject({ state: "ready", tools: 4 });
    const res = await lead.serverFetch(REF, { agent: "w" })("/api/me");
    expect(res.status).toBe(200);
    expect(f.api.at(-1)?.token).not.toBeNull();
    await lead.logout(REF, { agent: "w" });
    expect(credentials.data.size).toBe(0);
    expect(
      await problem(lead.serverFetch(REF, { agent: "w" })("/api/me")),
    ).toBe("needs_login");
  });

  test("is undone by a logout: the token is gone, and nothing is sent with it", async () => {
    const f = oauth();
    const credentials = memoryCredentials();
    const agent = await agentWith({ url: f.url }, { credentials });
    await logIn(agent, f);
    expect((await agent.ask()).text).toBe("done");
    await agent.logout(REF);
    expect(credentials.data.size).toBe(0);
    expect(part(agent)).toMatchObject({
      state: "needs_login",
      loginable: true,
      tools: 4,
    });
    const before = f.asked.length;
    expect(errorOf(await agent.ask())).toMatchObject(NEEDS_LOGIN);
    expect(f.asked.slice(before).map((a) => a.token)).toEqual([null]);
    await logIn(agent, f);
    expect((await agent.ask()).text).toBe("done");
  });

  test("made again while a call runs does not end the call; the next one is on the new login's connection", async () => {
    const f = oauth();
    const credentials = memoryCredentials();
    const agent = await agentWith({ url: f.url }, { credentials });
    await logIn(agent, f);
    const had = f.sessions();
    const running = agent.ask("wait");
    await until(() => f.calls() === 1, "the call");
    await logIn(agent, f);
    expect(part(agent)?.state).toBe("ready");
    f.release();
    expect((await running).text).toBe("done");
    expect(part(agent)?.state).toBe("idle");
    expect(f.sessions()).toBe(had);
    expect((await agent.ask()).text).toBe("done");
    expect(f.sessions()).toBe(had + 1);
    expect(f.asked.at(-1)?.token).toBe(
      (await stored(credentials, f.url)).accessToken,
    );
  });
});

describe("the host's own requests to a server", () => {
  test("go with its headers and login, to its origin alone", async () => {
    const f = oauth();
    const seen: Request[] = [];
    const elsewhere = Bun.serve({
      port: 0,
      fetch(req) {
        seen.push(req);
        return new Response("{}");
      },
    });
    opened.push(() => elsewhere.stop(true));
    const credentials = memoryCredentials();
    const agent = await agentWith(
      { url: f.url, headers: { "x-api-key": "configured-key" } },
      { credentials },
    );
    expect(part(agent)).toMatchObject({ fetchable: true, loginable: true });
    const send = agent.serverFetch(REF);
    expect(await problem(send("/api/me"))).toBe("needs_login");
    expect(f.api.map((a) => a.token)).toEqual([null]);

    await logIn(agent, f);
    const res = await send("/api/me", {
      headers: { "x-api-key": "the host's", "x-more": "1" },
    });
    expect(await res.json()).toEqual({ path: "/api/me", method: "GET" });
    const at = f.api.at(-1);
    const token = (await stored(credentials, f.url)).accessToken;
    expect(at?.token).toBe(token);
    // What was configured goes over the host's; the rest of the host's goes as it is.
    expect(at?.headers.get("x-api-key")).toBe("configured-key");
    expect(at?.headers.get("x-more")).toBe("1");
    // A URL of its own origin, whole, is as good as a path.
    const whole = new URL("/api/whole", f.url);
    expect((await send(whole, { method: "POST" })).status).toBe(200);
    expect(f.api.at(-1)?.path).toBe("/api/whole");

    for (const to of [
      `http://127.0.0.1:${elsewhere.port}/api/me`,
      `http://localhost:${new URL(f.url).port}/api/me`,
      "//example.invalid/api",
    ])
      expect(await problem(send(to))).toBe("elsewhere");
    expect(seen).toEqual([]);
    expect(
      await problem(agent.serverFetch({ ...REF, id: "server:x" })("/")),
    ).toBe("not_found");
  });

  test("a token it does not take is refreshed, and the request sent again; one that cannot be is a login to make", async () => {
    const f = oauth();
    const credentials = memoryCredentials();
    const agent = await agentWith({ url: f.url }, { credentials });
    await logIn(agent, f);
    const send = agent.serverFetch(REF);
    f.endAccess();
    const before = f.api.length;
    expect((await send("/api/me")).status).toBe(200);
    expect(f.refreshes()).toBe(1);
    expect(f.api.slice(before).map((a) => a.token !== null)).toEqual([
      true,
      true,
    ]);
    f.endAll();
    expect(await problem(send("/api/me"))).toBe("needs_login");
    expect(part(agent)).toMatchObject({ loginable: true });
  });

  test("without a login to have, its headers alone; a 401 is the server's answer", async () => {
    const f = oauth();
    const agent = await agentWith({
      url: f.url,
      headers: { "x-api-key": "configured-key" },
    });
    expect(part(agent)).toMatchObject({ fetchable: true });
    expect(part(agent)?.loginable).toBeUndefined();
    const res = await agent.serverFetch(REF)("/api/me");
    expect(res.status).toBe(401);
    expect(f.api.at(-1)?.headers.get("x-api-key")).toBe("configured-key");
    expect(f.api.at(-1)?.token).toBeNull();
  });

  test("end with the agent", async () => {
    const f = oauth();
    const agent = await agentWith(
      { url: f.url },
      { credentials: memoryCredentials() },
    );
    const send = agent.serverFetch(REF);
    await agent.close();
    expect(await problem(send("/api/me"))).toBe("not_found");
    expect(f.api).toEqual([]);
  });
});

describe("a refresh", () => {
  test("of a token that is over, before the call goes out; the new refresh token is stored", async () => {
    let now = Date.now();
    const f = oauth({ expiresIn: 100 });
    const credentials = memoryCredentials();
    const agent = await agentWith(
      { url: f.url },
      { credentials, now: () => now },
    );
    await logIn(agent, f);
    const was = await stored(credentials, f.url);
    now += 100_000;
    const before = f.asked.length;
    expect((await agent.ask()).text).toBe("done");
    const is = await stored(credentials, f.url);
    expect(is.refreshToken).not.toBe(was.refreshToken);
    expect(is.expiresAt).toBe(now + 100_000);
    expect({ ...is, accessToken: "", refreshToken: "", expiresAt: 0 }).toEqual({
      ...was,
      accessToken: "",
      refreshToken: "",
      expiresAt: 0,
    });
    // The old token was not tried.
    expect(f.asked.slice(before).map((a) => a.token)).toEqual([is.accessToken]);
    const sent = f.log.at(-1)?.body;
    expect([sent?.get("grant_type"), sent?.get("resource")]).toEqual([
      "refresh_token",
      f.url,
    ]);
    // And again, with the one that replaced it.
    f.endAccess();
    expect((await agent.ask()).text).toBe("done");
    expect(f.refreshes()).toBe(2);
  });

  test("is one request, however many calls and agents need it", async () => {
    const f = oauth();
    const credentials = memoryCredentials();
    const agents = [
      await agentWith({ url: f.url }, { credentials, pool: mcpPool() }),
      await agentWith({ url: f.url }, { credentials }),
    ];
    await logIn(agents[0] as Agent, f);
    await until(() => part(agents[1] as Agent)?.state === "ready", "both");
    f.endAccess();
    const calls = await Promise.all(
      agents.flatMap((a) => [a.ask(), a.ask(), a.ask()]),
    );
    expect(calls.map((c) => c.text)).toEqual(calls.map(() => "done"));
    expect(f.refreshes()).toBe(1);
    expect(f.calls()).toBeGreaterThanOrEqual(calls.length);
  });

  test("that fails for now keeps the login; one that is refused ends it", async () => {
    const f = oauth();
    const credentials = memoryCredentials();
    const agent = await agentWith(
      { url: f.url },
      { credentials, failFastMs: 0 },
    );
    await logIn(agent, f);
    const was = await stored(credentials, f.url);
    f.endAccess();
    for (const answer of [
      () => new Response("busy", { status: 503 }),
      () => Response.json({ error: "invalid_grant" }, { status: 500 }),
      () =>
        Response.json({ error: "temporarily_unavailable" }, { status: 400 }),
      () => new Response("<html>", { status: 200 }),
    ]) {
      f.answerTokens(answer);
      const e = errorOf(await agent.ask());
      expect(e).toMatchObject({
        code: "unavailable",
        retry: "later",
        details: { delivery: "not_sent" },
      });
      expect((e?.details as { reason?: string }).reason).toBeUndefined();
      expect(part(agent)).toMatchObject({
        state: "failed",
        reason: "connect_failed",
      });
      expect(await stored(credentials, f.url)).toEqual(was);
    }
    // A client it does not know now may be one it knows again: kept, but a login is needed.
    f.answerTokens(() =>
      Response.json({ error: "invalid_client" }, { status: 401 }),
    );
    expect(errorOf(await agent.ask())).toMatchObject(NEEDS_LOGIN);
    expect(await stored(credentials, f.url)).toEqual(was);
    f.answerTokens(null);
    expect((await agent.ask()).text).toBe("done");

    f.endAll();
    expect(errorOf(await agent.ask())).toMatchObject(NEEDS_LOGIN);
    expect(part(agent)?.state).toBe("needs_login");
    expect(credentials.data.size).toBe(0);
  });

  test("another process was faster: its token is taken, not deleted", async () => {
    const f = oauth();
    const credentials = memoryCredentials();
    const agent = await agentWith({ url: f.url }, { credentials });
    await logIn(agent, f);
    const was = await stored(credentials, f.url);
    let behind = false;
    const other = await agentWith(
      { url: f.url },
      {
        credentials: {
          ...credentials,
          // It reads before the first has written, and asks after: with a refresh token that is spent.
          get: async (url) =>
            behind && f.refreshes() < 2 ? was : credentials.get(url),
        },
      },
    );
    f.endAccess();
    expect((await agent.ask()).text).toBe("done");
    behind = true;
    expect((await other.ask()).text).toBe("done");
    expect(f.refreshes()).toBe(2);
    const is = await stored(credentials, f.url);
    expect(is.accessToken).not.toBe(was.accessToken);
    expect(f.asked.at(-1)?.token).toBe(is.accessToken);
  });

  test("what the store would not take is used, and stored when it will", async () => {
    const f = oauth();
    const inner = memoryCredentials();
    let broken = false;
    const credentials: CredentialStore = {
      ...inner,
      put: async (...a) => {
        if (broken) throw new Error("full");
        await inner.put(...a);
      },
    };
    const agent = await agentWith({ url: f.url }, { credentials });
    await logIn(agent, f);
    const was = await stored(inner, f.url);
    broken = true;
    for (let i = 0; i < 2; i++) {
      f.endAccess();
      expect((await agent.ask()).text).toBe("done");
    }
    expect(await stored(inner, f.url)).toEqual(was);
    broken = false;
    expect((await agent.ask()).text).toBe("done");
    expect((await stored(inner, f.url)).refreshToken).not.toBe(
      was.refreshToken,
    );
  });

  test("a logout while it runs stays one", async () => {
    const f = oauth();
    const credentials = memoryCredentials();
    const agent = await agentWith({ url: f.url }, { credentials });
    await logIn(agent, f);
    f.endAccess();
    const { client, refreshToken } = await stored(credentials, f.url);
    let answer: (r: Response) => void = () => undefined;
    let reached = false;
    f.answerTokens(() => {
      reached = true;
      return new Promise<Response>((r) => {
        answer = r;
      });
    });
    const call = agent.ask();
    await until(() => reached, "the refresh");
    expect(client.id && refreshToken).toBeTruthy();
    const out = agent.logout(REF);
    answer(Response.json({ access_token: "late-token", token_type: "Bearer" }));
    await out;
    expect(errorOf(await call)?.code).toBe("unavailable");
    expect(credentials.data.size).toBe(0);
    expect(f.asked.some((a) => a.token === "late-token")).toBe(false);
  });
});

describe("a refresh that begins while the store deletes the login", () => {
  test("does not bring it back", async () => {
    const f = oauth();
    const inner = memoryCredentials();
    const deleting = Promise.withResolvers<void>();
    let begun = false;
    const credentials: CredentialStore = {
      ...inner,
      delete: async (url) => {
        begun = true;
        await deleting.promise;
        await inner.delete(url);
      },
    };
    const agent = await agentWith({ url: f.url }, { credentials });
    await logIn(agent, f);
    f.endAccess();
    const answer = Promise.withResolvers<Response>();
    let reached = false;
    f.answerTokens(() => {
      reached = true;
      return answer.promise;
    });
    const out = agent.logout(REF);
    await until(() => begun, "the delete");
    const call = agent.ask();
    await until(() => reached, "the refresh");
    deleting.resolve();
    await out;
    answer.resolve(
      Response.json({ access_token: "late-token", token_type: "Bearer" }),
    );
    expect(errorOf(await call)?.code).toBe("unavailable");
    await agent.ask();
    expect(inner.data.size).toBe(0);
    expect(f.asked.some((a) => a.token === "late-token")).toBe(false);
    expect(part(agent)?.state).toBe("needs_login");
  });
});

describe("what a server is sent stays with it", () => {
  test("headers and tokens do not follow a redirect to another origin", async () => {
    const f = oauth();
    const seen: Headers[] = [];
    const elsewhere = Bun.serve({
      port: 0,
      fetch(req) {
        seen.push(req.headers);
        return new Response("{}");
      },
    });
    opened.push(() => elsewhere.stop(true));
    const credentials = memoryCredentials();
    const agent = await agentWith(
      { url: f.url, headers: { "x-api-key": "configured-key" } },
      { credentials },
    );
    await logIn(agent, f);
    // What was configured went to the server; the authorization server is another origin.
    expect(f.asked.at(-1)?.headers.get("x-api-key")).toBe("configured-key");
    expect(f.log.length).toBeGreaterThan(0);
    expect(f.log.some((r) => r.headers.has("x-api-key"))).toBe(false);
    for (const status of [307, 308, 302]) {
      f.move(`http://127.0.0.1:${elsewhere.port}/mcp`, status);
      expect(errorOf(await agent.ask())).toMatchObject({
        code: "unavailable",
        details: { delivery: "server_error", code: status },
      });
    }
    // Another name is another origin too, at the start as in a call.
    f.move(`http://localhost:${elsewhere.port}/mcp`);
    const fresh = await agentWith(
      { url: f.url, headers: { "x-api-key": "configured-key" } },
      { credentials },
    );
    expect(part(fresh)?.state).toBe("failed");
    expect(seen).toEqual([]);
  });

  test("no token, code or secret in telemetry, events, status, receipts, the journal or the kit's store", async () => {
    const f = oauth({ clients: { known: "client-secret-1" } });
    const sink = memorySink();
    const blobs = memoryKv();
    const store = memoryKv();
    const cache = memoryKv();
    const credentials = memoryCredentials();
    const agent = await agentWith(
      { url: f.url, headers: { "x-api-key": "configured-key" } },
      {
        credentials,
        cache,
        failFastMs: 0,
        login: {
          client: () => ({
            clientId: "known",
            clientSecret: "client-secret-1",
          }),
        },
      },
      {
        store,
        beside: [journal()],
        telemetry: createTelemetry({
          sinks: [sink],
          content: "masked",
          blobs: kvBlobs(blobs),
        }),
      },
    );
    const texts: unknown[] = [];
    const note = async (o: Promise<CallOutcome>) => texts.push(await o);
    await logIn(agent, f);
    await note(agent.ask());
    await note(agent.ask("admin"));
    // A server that says the token back in its error.
    await note(agent.ask("leak"));
    expect(JSON.stringify(texts)).toContain("you sent •••");
    f.endAccess();
    await note(agent.ask());
    f.answerTokens(() => new Response("oops", { status: 500 }));
    f.endAccess();
    await note(agent.ask());
    f.answerTokens(null);
    f.endAll();
    await note(agent.ask());
    const { url, state } = await agent.login(REF);
    const answer = f.approve(url);
    f.answerTokens(() =>
      Response.json({ error: "invalid_grant", error_description: answer }),
    );
    const refused = await agent.completeLogin(state, answer).catch((e) => e);
    texts.push(String(refused), JSON.stringify(refused));
    f.answerTokens(null);
    await logIn(agent, f);
    const status = JSON.stringify(agent.plugins());
    await agent.close();

    const said = {
      status,
      calls: JSON.stringify(texts),
      events: JSON.stringify(agent.events),
      telemetry: JSON.stringify(
        await Promise.all(
          (await sink.traces()).map((t) => sink.events(t.trace)),
        ),
      ),
      blobs: JSON.stringify([...blobs.data]),
      store: JSON.stringify([...store.data]),
      cache: JSON.stringify([...cache.data]),
    };
    expect(said.telemetry).toContain("m.mcp.needs_auth");
    expect(said.events).toContain("needs_login");
    expect(said.store).toContain("a/receipts/");
    expect(said.store).toContain("a/journal/");
    const verifiers = f.log.flatMap((r) => r.body.get("code_verifier") ?? []);
    expect(verifiers.length).toBe(3);
    expect(f.secrets.length).toBeGreaterThan(8);
    const secrets = [...f.secrets, ...verifiers, "configured-key", state];
    for (const [where, text] of Object.entries(said))
      for (const s of secrets)
        if (text.includes(s)) throw new Error(`${s} is in the ${where}`);
  });
});

describe("a pool", () => {
  test("never shares a connection between two stores, nor with none", async () => {
    const f = oauth();
    const pool = mcpPool();
    const [mine, theirs] = [memoryCredentials(), memoryCredentials()];
    const me = await agentWith({ url: f.url }, { pool, credentials: mine });
    const alsoMe = await agentWith({ url: f.url }, { pool, credentials: mine });
    const them = await agentWith({ url: f.url }, { pool, credentials: theirs });
    const nobody = await agentWith({ url: f.url }, { pool });
    await logIn(me, f);
    await until(() => part(alsoMe)?.state === "ready", "the same store");
    expect(f.asked.filter((a) => a.method === "tools/list").length).toBe(1);
    for (const other of [them, nobody]) {
      expect(part(other)?.state).toBe("needs_login");
      expect(await other.reconnect(REF)).toBe("failed");
    }
    await logIn(them, f);
    await Promise.all([me.ask(), them.ask()]);
    const tokens = f.asked
      .filter((a) => a.method === "tools/call")
      .map((a) => a.token);
    expect(tokens.sort()).toEqual(
      [
        (await stored(mine, f.url)).accessToken,
        (await stored(theirs, f.url)).accessToken,
      ].sort(),
    );
    // Logging out is of one store.
    await me.logout(REF);
    expect(part(alsoMe)?.state).toBe("needs_login");
    expect((await them.ask()).text).toBe("done");
  });
});

describe("a plugin directory", () => {
  test("a server's `auth` and `oauth`, with their values from the environment", async () => {
    const dir = mkdtempSync(join(tmpdir(), "plugin-"));
    await mkdir(join(dir, "skills"));
    await writeFile(join(dir, "plugin.json"), JSON.stringify({ name: "pl" }));
    const url = "https://tools.example/mcp";
    const v = (name: string) => `\${${name}}`;
    await writeFile(
      join(dir, "mcp.json"),
      JSON.stringify({
        mcpServers: {
          plain: { url, auth: false },
          client: {
            url,
            oauth: { clientId: "id", clientSecret: v("SECRET"), scopes: "a b" },
          },
          unset: { url, oauth: { clientId: v("UNSET") } },
          odd: { url, auth: "yes" },
          odder: { url, oauth: { clientId: 7 } },
        },
      }),
    );
    const p = await loadPlugin(dir, { env: { SECRET: "s" } });
    expect(p.servers).toEqual([
      { name: "plain", url, auth: false },
      {
        name: "client",
        url,
        oauth: { clientId: "id", clientSecret: "s", scopes: ["a", "b"] },
      },
    ]);
    expect(p.parts).toMatchObject([
      { id: "server:unset", state: "needs_setup", missing: ["UNSET"] },
      { id: "server:odd", state: "failed", reason: "spec_invalid" },
      { id: "server:odder", state: "failed", reason: "spec_invalid" },
    ]);
  });
});
