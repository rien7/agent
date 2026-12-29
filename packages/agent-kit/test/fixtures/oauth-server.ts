/**
 * An MCP server over HTTP that wants a Bearer token, and the authorization
 * server that gives them: discovery, registration, codes with PKCE, and
 * refresh tokens that are good once. All in memory; tests steer it.
 */

import { createHash } from "node:crypto";

type Json = Record<string, unknown>;
const json = (body: Json, status = 200, headers = {}) =>
  Response.json(body, { status, headers });

export interface OAuthServerOptions {
  /** `bearer`: 401 with a challenge; `bare`: 401 without one; `unfounded`: a challenge, and no metadata anywhere. Default: bearer. */
  challenge?: "bearer" | "bare" | "unfounded";
  /** Clients registered beforehand, with their secrets; registration is closed then. */
  clients?: Record<string, string>;
  /** Seconds an access token is said to be good for. */
  expiresIn?: number;
  /** Name another resource than the MCP server. */
  resource?: string;
}

export function oauthServer(o: OAuthServerOptions = {}) {
  let n = 0;
  /** Every secret handed out or taken: none may turn up anywhere. */
  const secrets: string[] = [];
  const secret = (kind: string) => {
    // Not token-shaped, so that nothing hides it by its looks.
    const s = `${kind}.${++n}.${Math.random().toString(36).slice(2)}`;
    secrets.push(s);
    return s;
  };
  const clients = new Map<string, { secret?: string; redirects?: string[] }>(
    Object.entries(o.clients ?? {}).map(([id, s]) => [id, { secret: s }]),
  );
  secrets.push(...Object.values(o.clients ?? {}));
  const codes = new Map<string, URLSearchParams>();
  const access = new Map<string, { scope: string }>();
  const refresh = new Map<string, { scope: string; client: string }>();
  const log: { path: string; body: URLSearchParams; headers: Headers }[] = [];
  let registered = 0;
  /** What the token endpoint answers instead. */
  let down: (() => Response | Promise<Response>) | null = null;

  const issue = (client: string, scope: string) => {
    const at = secret("access");
    const rt = secret("refresh");
    access.set(at, { scope });
    refresh.set(rt, { scope, client });
    return json({
      access_token: at,
      refresh_token: rt,
      token_type: "Bearer",
      expires_in: o.expiresIn ?? 3_600,
      scope,
    });
  };

  const as = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const base = url.origin;
      if (url.pathname === "/.well-known/oauth-authorization-server")
        return json({
          issuer: base,
          authorization_endpoint: `${base}/authorize`,
          token_endpoint: `${base}/token`,
          ...(o.clients ? {} : { registration_endpoint: `${base}/register` }),
          response_types_supported: ["code"],
          code_challenge_methods_supported: ["S256"],
        });
      if (url.pathname === "/register") {
        const asked = (await req.json()) as Json;
        log.push({
          path: "/register",
          body: new URLSearchParams(),
          headers: req.headers,
        });
        const id = `client-${++registered}`;
        clients.set(id, { redirects: asked.redirect_uris as string[] });
        return json({ ...asked, client_id: id }, 201);
      }
      if (url.pathname !== "/token") return new Response(null, { status: 404 });
      const body = new URLSearchParams(await req.text());
      log.push({ path: "/token", body, headers: req.headers });
      if (down) return down();
      const basic = req.headers.get("authorization")?.replace(/^Basic /, "");
      const [id, given] = basic
        ? atob(basic).split(":")
        : [body.get("client_id"), body.get("client_secret") ?? undefined];
      const client = clients.get(id ?? "");
      if (!client || client.secret !== given)
        return json({ error: "invalid_client" }, 401);
      if (body.get("grant_type") === "refresh_token") {
        const token = body.get("refresh_token") ?? "";
        const had = refresh.get(token);
        if (!had || had.client !== id)
          // It says back what it was given, as some do.
          return json(
            { error: "invalid_grant", error_description: `no ${token}` },
            400,
          );
        refresh.delete(token);
        return issue(id as string, had.scope);
      }
      const code = codes.get(body.get("code") ?? "");
      codes.delete(body.get("code") ?? "");
      const proof = createHash("sha256")
        .update(body.get("code_verifier") ?? "")
        .digest("base64url");
      if (
        !code ||
        code.get("client_id") !== id ||
        code.get("code_challenge") !== proof ||
        code.get("redirect_uri") !== body.get("redirect_uri") ||
        code.get("resource") !== body.get("resource")
      )
        return json({ error: "invalid_grant" }, 400);
      return issue(id as string, code.get("scope") ?? "");
    },
  });
  const issuer = `http://127.0.0.1:${as.port}`;

  /** What the MCP endpoint was asked: the method, and the token it came with. */
  const asked: { method: string; token: string | null; headers: Headers }[] =
    [];
  /** What the rest of the server (`/api/…`) was asked, and with which token. */
  const api: { path: string; token: string | null; headers: Headers }[] = [];
  const waiting = Promise.withResolvers<void>();
  /** Where the MCP endpoint sends everyone instead. */
  let moved: { to: string; status: number } | null = null;
  const mcp = Bun.serve({
    port: 0,
    async fetch(req) {
      const url = new URL(req.url);
      const metadata = `${url.origin}/.well-known/oauth-protected-resource/mcp`;
      if (url.href === metadata && !o.challenge)
        return json({
          resource: o.resource ?? `${url.origin}/mcp`,
          authorization_servers: [issuer],
          scopes_supported: ["use"],
        });
      if (url.pathname.startsWith("/api/")) {
        const token =
          req.headers.get("authorization")?.replace(/^Bearer /, "") ?? null;
        api.push({ path: url.pathname, token, headers: req.headers });
        if (!access.get(token ?? ""))
          return new Response("no", {
            status: 401,
            headers: {
              "www-authenticate": `Bearer realm="mcp", resource_metadata="${metadata}"`,
            },
          });
        return json({ path: url.pathname, method: req.method });
      }
      if (url.pathname !== "/mcp") return new Response(null, { status: 404 });
      if (moved)
        return new Response(null, {
          status: moved.status,
          headers: { location: moved.to },
        });
      if (req.method !== "POST") return new Response(null, { status: 405 });
      const m = (await req.json()) as {
        id?: number;
        method: string;
        params?: { name?: string };
      };
      const token =
        req.headers.get("authorization")?.replace(/^Bearer /, "") ?? null;
      asked.push({ method: m.method, token, headers: req.headers });
      const has = access.get(token ?? "");
      const challenge = (more: string) => ({
        "www-authenticate": `Bearer realm="mcp"${more}, resource_metadata="${metadata}"`,
      });
      if (!has)
        return new Response(`no: ${token}`, {
          status: 401,
          headers: o.challenge === "bare" ? {} : challenge(""),
        });
      if (m.params?.name === "admin" && !has.scope.split(" ").includes("admin"))
        return new Response("no", {
          status: 403,
          headers: challenge(', error="insufficient_scope", scope="admin"'),
        });
      if (m.id === undefined) return new Response(null, { status: 202 });
      const reply = (result: Json, headers = {}) =>
        json({ jsonrpc: "2.0", id: m.id, result }, 200, headers);
      if (m.method === "initialize")
        return reply(
          {
            protocolVersion: "2025-06-18",
            capabilities: { tools: {} },
            serverInfo: { name: "guarded", version: "0" },
          },
          { "mcp-session-id": `s${asked.length}` },
        );
      if (m.method === "tools/list")
        return reply({
          tools: ["do", "admin", "leak", "wait"].map((name) => ({
            name,
            inputSchema: { type: "object" },
          })),
        });
      if (m.params?.name === "leak")
        return json({
          jsonrpc: "2.0",
          id: m.id,
          error: { code: -32603, message: `you sent ${token}` },
        });
      if (m.params?.name === "wait") await waiting.promise;
      return reply({ content: [{ type: "text", text: "done" }] });
    },
  });
  const url = `http://127.0.0.1:${mcp.port}/mcp`;

  const tokenRequests = (grant: string) =>
    log.filter((r) => r.body.get("grant_type") === grant);

  return {
    url,
    issuer,
    secrets,
    asked,
    api,
    log,
    registrations: () => registered,
    refreshes: () => tokenRequests("refresh_token").length,
    calls: () => asked.filter((a) => a.method === "tools/call").length,
    sessions: () => asked.filter((a) => a.method === "initialize").length,
    /** Let the calls of `wait` end. */
    release: () => waiting.resolve(),
    /** What a person's browser does with a login's URL: where it is sent back to. */
    approve(login: string): string {
      const q = new URL(login).searchParams;
      const code = secret("code");
      codes.set(code, q);
      const back = new URL(q.get("redirect_uri") as string);
      back.searchParams.set("code", code);
      back.searchParams.set("state", q.get("state") as string);
      return back.href;
    },
    /** End every access token there is. */
    endAccess: () => access.clear(),
    /** End every refresh token too. */
    endAll() {
      access.clear();
      refresh.clear();
    },
    /** Answer token requests with this; null: as ever. */
    answerTokens(f: typeof down) {
      down = f;
    },
    move(to: string | null, status = 307) {
      moved = to === null ? null : { to, status };
    },
    stop: () => Promise.all([as.stop(true), mcp.stop(true)]),
  };
}
