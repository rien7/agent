/**
 * Logins (OAuth) to MCP servers over HTTP, in two halves that share only the
 * host's credential store.
 *
 * - What a connection does (`authFetch`, `freshen`): it sends the stored
 *   token, refreshes it, and says when a login is needed (`LoginNeeded`). It
 *   opens nothing, registers nothing and starts no login.
 * - What a person starts, through the host (`beginLogin`).
 *
 * The SDK's own flow (`authProvider`) is not used, only its requests: on a
 * 401 it does all of the above in one, asks an authorization server with the
 * headers meant for the MCP server, and takes a refresh that failed for one
 * that was refused.
 *
 * Nothing here says a token, code or secret: no text of an authorization
 * server's is passed on, only what kind of answer it was.
 *
 * Needs `@modelcontextprotocol/sdk`.
 */

import { createHash, randomBytes } from "node:crypto";
import {
  discoverAuthorizationServerMetadata,
  discoverOAuthProtectedResourceMetadata,
  exchangeAuthorization,
  refreshAuthorization,
  registerClient,
  startAuthorization,
} from "@modelcontextprotocol/sdk/client/auth.js";
import { StreamableHTTPError } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  OAuthError,
  ServerError,
} from "@modelcontextprotocol/sdk/server/auth/errors.js";
import type {
  AuthorizationServerMetadata,
  OAuthClientInformationMixed,
  OAuthTokens,
} from "@modelcontextprotocol/sdk/shared/auth.js";
import { checkResourceAllowed } from "@modelcontextprotocol/sdk/shared/auth-utils.js";
import type { FetchLike } from "@modelcontextprotocol/sdk/shared/transport.js";
import { MASK } from "@rien7/agent-tools";
import type { CredentialStore, ServerCredentials } from "./credentials.ts";
import { kitDefaults } from "./defaults.ts";
import {
  LoginError,
  type LoginStart,
  type ServerFetch,
  ServerFetchError,
} from "./plugin-status.ts";
import type { OAuthClient } from "./types.ts";

/** What a server's logins are kept under. */
export function canonicalUrl(url: string): string {
  const u = new URL(url);
  u.hash = "";
  u.username = "";
  u.password = "";
  return u.href;
}

/** The server wants a login, and there is none it takes. */
export class LoginNeeded extends Error {
  constructor(
    message: string,
    /** Which token it would not take (`seenOf`). */
    readonly seen: string,
    /** The login is good, but does not allow this call. */
    readonly more: boolean = false,
  ) {
    super(message);
  }
}

/** A login that could not be refreshed or read for now: it is kept, and tried again. */
export class LoginUnsettled extends Error {}

/** A token, as what tells it from another. */
export const seenOf = (c: ServerCredentials | undefined): string =>
  c ? createHash("sha256").update(c.accessToken).digest("hex") : "";

/** What a server says when it wants a login (`WWW-Authenticate: Bearer`). */
interface Challenge {
  metadataUrl?: URL;
  scope?: string;
}

function challengeOf(res: Response): Challenge | null {
  const said = res.headers.get("www-authenticate");
  if (!said || !/(?:^|,\s*)bearer(?=$|[\s,])/i.test(said)) return null;
  const field = (name: string) => {
    const m = new RegExp(`(?:^|[\\s,])${name}=(?:"([^"]*)"|([^\\s,]+))`, "i");
    const [, quoted, bare] = m.exec(said) ?? [];
    return quoted || bare || undefined;
  };
  const at = field("resource_metadata");
  const scope = field("scope");
  return {
    ...(at && URL.canParse(at) ? { metadataUrl: new URL(at) } : {}),
    ...(scope ? { scope } : {}),
  };
}

type Changed = "login" | "logout";

/** A credential store as the kit uses it: one for each store, whoever has it. */
export interface Vault {
  /** Names the store: connections with another are never shared with this one's. */
  readonly id: number;
  /** The login there is, whatever became of its token. */
  get(url: string): Promise<ServerCredentials | undefined>;
  /** Whether the token last seen here is over. */
  due(url: string, now: number): boolean;
  /** Another token than this one: the one stored since, else a new one. One request, however many ask. */
  renew(at: Access, used: ServerCredentials): Promise<ServerCredentials>;
  /** Keep a login a person made. */
  keep(url: string, c: ServerCredentials): Promise<void>;
  /** Delete the login. */
  forget(url: string): Promise<void>;
  /** Told once a login is there, or gone, by a person's act. */
  watch(url: string, f: (what: Changed) => void): () => void;
  /** What the server last asked for. */
  challenges: Map<string, Challenge>;
  /** Without the tokens and secrets seen here. */
  mask(text: string): string;
}

/** A server, as its logins are used. */
export interface Access {
  /** Its canonical URL. */
  url: string;
  /** Configured for the server: they go to its origin alone. */
  headers: Readonly<Record<string, string>>;
  /** Null: the host gave no store, so there is never a login. */
  vault: Vault | null;
  now: () => number;
}

const vaults = new WeakMap<CredentialStore, Vault>();
let made = 0;

export function vaultOf(store: CredentialStore): Vault {
  let v = vaults.get(store);
  if (!v) {
    v = makeVault(store, ++made);
    vaults.set(store, v);
  }
  return v;
}

const isCredentials = (v: unknown): v is ServerCredentials => {
  const c = v as Partial<ServerCredentials> | null | undefined;
  return (
    typeof c?.accessToken === "string" &&
    typeof c.issuer === "string" &&
    typeof c.client?.id === "string"
  );
};

/** Secrets are masked where they turn up; the last so many are known. */
const SECRETS = 256;

function makeVault(store: CredentialStore, id: number): Vault {
  const refreshing = new Map<string, Promise<ServerCredentials>>();
  /** A refreshed login the store would not take, and the refresh token it is in place of. */
  const unkept = new Map<
    string,
    { of: string | undefined; now: ServerCredentials }
  >();
  /** Counts a person's acts: a refresh that began before one does not undo it. */
  const acts = new Map<string, number>();
  const watchers = new Map<string, Set<(what: Changed) => void>>();
  const ends = new Map<string, number | undefined>();
  const secrets = new Set<string>();

  const saw = (url: string, c: ServerCredentials | undefined) => {
    ends.set(url, c?.expiresAt);
    for (const s of [c?.accessToken, c?.refreshToken, c?.client.secret])
      if (s) {
        secrets.delete(s);
        secrets.add(s);
      }
    while (secrets.size > SECRETS)
      secrets.delete(secrets.values().next().value as string);
    return c;
  };
  const read = async (url: string) => {
    let c: unknown;
    try {
      c = await store.get(url);
    } catch {
      throw new LoginUnsettled("the credential store could not be read");
    }
    return isCredentials(c) ? c : undefined;
  };
  const get = async (url: string) => {
    const mine = unkept.get(url);
    if (!mine) return saw(url, await read(url));
    const stored = await read(url).catch(() => null);
    // Another login since, or none any more: that is what holds.
    if (stored !== null && stored?.refreshToken !== mine.of) {
      unkept.delete(url);
      return saw(url, stored);
    }
    if (stored)
      await store.put(url, mine.now).then(
        () => unkept.delete(url),
        () => undefined,
      );
    return saw(url, mine.now);
  };
  const act = (url: string) => acts.set(url, (acts.get(url) ?? 0) + 1);
  const tell = (url: string, what: Changed) => {
    for (const f of [...(watchers.get(url) ?? [])]) f(what);
  };

  async function refresh(at: Access, used: ServerCredentials) {
    const { url } = at;
    const began = acts.get(url);
    const c = await get(url);
    if (!c) throw new LoginNeeded("the server needs a login", seenOf(c));
    // Refreshed by another process, or a new login.
    if (c.accessToken !== used.accessToken) return c;
    if (!c.refreshToken)
      throw new LoginNeeded("the login is over; it needs a new one", seenOf(c));
    let tokens: OAuthTokens;
    try {
      tokens = await refreshedBy(at, c, c.refreshToken);
    } catch (e) {
      const code = refusalOf(e);
      if (code === null)
        throw new LoginUnsettled(
          `the login could not be refreshed: ${reasonOf(e)}`,
        );
      const stored = await get(url);
      if (stored && stored.refreshToken !== c.refreshToken) return stored;
      if (code === "invalid_grant" && acts.get(url) === began)
        try {
          await store.delete(url);
          saw(url, undefined);
        } catch {
          // It is refused again next time.
        }
      throw new LoginNeeded(
        `the login is over; it needs a new one (${code})`,
        seenOf(c),
      );
    }
    const next = credentialsOf(tokens, c, at.now());
    // Logged in or out meanwhile: this one is of the past.
    if (acts.get(url) !== began) {
      const now = await get(url);
      if (now) return now;
      throw new LoginNeeded("the server needs a login", seenOf(now));
    }
    // Kept before anyone uses it. What cannot be is not lost while the process lives.
    try {
      await store.put(url, next);
      unkept.delete(url);
    } catch {
      unkept.set(url, { of: unkept.get(url)?.of ?? c.refreshToken, now: next });
    }
    saw(url, next);
    return next;
  }

  /** Let a refresh end: what it writes would come after. */
  const settled = async (url: string) => {
    act(url);
    await refreshing.get(url)?.catch(() => undefined);
    unkept.delete(url);
  };

  return {
    id,
    get,
    due: (url, now) => now >= (ends.get(url) ?? Number.POSITIVE_INFINITY),
    renew(at, used) {
      let p = refreshing.get(at.url);
      if (!p) {
        p = refresh(at, used).finally(() => refreshing.delete(at.url));
        refreshing.set(at.url, p);
      }
      return p;
    },
    async keep(url, c) {
      await settled(url);
      saw(url, c);
      await store.put(url, c);
      // A refresh that began while it was written had read what was there before.
      act(url);
      tell(url, "login");
    },
    async forget(url) {
      await settled(url);
      await store.delete(url);
      act(url);
      ends.delete(url);
      tell(url, "logout");
    },
    watch(url, f) {
      const all = watchers.get(url) ?? new Set();
      watchers.set(url, all.add(f));
      return () => {
        all.delete(f);
        if (all.size === 0 && watchers.get(url) === all) watchers.delete(url);
      };
    },
    challenges: new Map(),
    mask: (text) => maskAll(text, secrets),
  };
}

/** The longest first: one may be part of another. */
export const maskAll = (text: string, secrets: Iterable<string>): string => {
  let out = text;
  for (const s of [...secrets].sort((a, b) => b.length - a.length))
    if (s.length >= 6) out = out.replaceAll(s, MASK);
  return out;
};

// ---------------------------------------------------------------------------
// Asking an authorization server

/** It did not answer the question: a status that says nothing of the login. */
class NoAnswer extends Error {}

/** The refusal's code; null: it was none, and may go otherwise next time. */
const refusalOf = (e: unknown): string | null =>
  e instanceof OAuthError &&
  !(e instanceof ServerError) &&
  e.errorCode !== "temporarily_unavailable" &&
  e.errorCode !== "too_many_requests"
    ? e.errorCode
    : null;

/** What went wrong, without the text that came with it. */
const reasonOf = (e: unknown): string => {
  if (e instanceof NoAnswer) return e.message;
  if (e instanceof OAuthError) return e.errorCode;
  if (e instanceof Error && e.name === "TimeoutError")
    return "no answer in time";
  return "no usable answer from the authorization server";
};

/** For everything but the MCP requests: the server's configured headers on its own origin, none elsewhere; a limit on the time; an answer that is none is thrown. */
const plainFetch =
  (at: Access): FetchLike =>
  async (to, init) => {
    const headers = new Headers(init?.headers);
    if (new URL(to).origin === new URL(at.url).origin)
      for (const [k, v] of Object.entries(at.headers))
        if (!headers.has(k)) headers.set(k, v);
    const res = await fetch(to, {
      ...init,
      headers,
      signal: AbortSignal.timeout(kitDefaults.mcp.authTimeoutMs),
    });
    if (res.status >= 500 || res.status === 429 || res.status === 408) {
      await res.body?.cancel();
      throw new NoAnswer(`HTTP ${res.status}`);
    }
    return res;
  };

/** Https, or this machine: where a login may go (OAuth 2.1). */
const secure = (url: string): boolean => {
  if (!URL.canParse(url)) return false;
  const { protocol, hostname } = new URL(url);
  return (
    protocol === "https:" ||
    (protocol === "http:" &&
      ["localhost", "127.0.0.1", "[::1]"].includes(hostname))
  );
};

/** An authorization server's metadata, if it has what a login takes. */
async function metadataOf(
  at: Access,
  issuer: string,
): Promise<AuthorizationServerMetadata | undefined> {
  const m = await discoverAuthorizationServerMetadata(issuer, {
    fetchFn: plainFetch(at),
  });
  return m && secure(m.token_endpoint) && secure(m.authorization_endpoint)
    ? m
    : undefined;
}

/** What a login to the server takes; null: it has no such thing, whatever its 401 said. */
async function discover(at: Access, challenge: Challenge) {
  const resource = await discoverOAuthProtectedResourceMetadata(
    at.url,
    challenge.metadataUrl
      ? { resourceMetadataUrl: challenge.metadataUrl }
      : undefined,
    plainFetch(at),
  ).catch((e) => {
    // Not there is an answer; none is not.
    if (e instanceof NoAnswer) throw e;
    return undefined;
  });
  // A token is asked for this server, not for another one it names.
  if (
    resource &&
    !(
      URL.canParse(resource.resource) &&
      checkResourceAllowed({
        requestedResource: at.url,
        configuredResource: resource.resource,
      })
    )
  )
    return null;
  // Without resource metadata, a server's own origin is its authorization server (MCP's first authorization spec).
  const issuer =
    resource?.authorization_servers?.[0] ?? new URL("/", at.url).href;
  const metadata = await metadataOf(at, issuer);
  return metadata
    ? {
        issuer,
        metadata,
        resource: resource?.resource ?? at.url,
        scopes: resource?.scopes_supported,
      }
    : null;
}

const clientOf = (c: ServerCredentials["client"]) =>
  ({
    client_id: c.id,
    ...(c.secret === undefined ? {} : { client_secret: c.secret }),
    ...(c.method === undefined ? {} : { token_endpoint_auth_method: c.method }),
  }) as OAuthClientInformationMixed;

async function refreshedBy(
  at: Access,
  c: ServerCredentials,
  refreshToken: string,
): Promise<OAuthTokens> {
  // From who gave it, wherever the MCP server points now.
  const metadata = await metadataOf(at, c.issuer);
  if (!metadata) throw new NoAnswer("its authorization server is not there");
  return refreshAuthorization(c.issuer, {
    metadata,
    clientInformation: clientOf(c.client),
    refreshToken,
    resource: c.resource,
    fetchFn: plainFetch(at),
  });
}

/** New tokens in place of `was`'s; what they do not say stays. */
const credentialsOf = (
  t: OAuthTokens,
  was: Pick<ServerCredentials, "issuer" | "client" | "resource"> &
    Partial<ServerCredentials>,
  now: number,
): ServerCredentials => {
  const refreshToken = t.refresh_token ?? was.refreshToken;
  const scope = t.scope ?? was.scope;
  return {
    issuer: was.issuer,
    client: was.client,
    resource: was.resource,
    accessToken: t.access_token,
    ...(refreshToken ? { refreshToken } : {}),
    ...(t.expires_in === undefined
      ? {}
      : { expiresAt: now + t.expires_in * 1_000 }),
    ...(scope ? { scope } : {}),
  };
};

// ---------------------------------------------------------------------------
// A connection's side

/** The login there is, its token refreshed when it is over: before anything is sent with it. */
export async function freshen(
  at: Access,
): Promise<ServerCredentials | undefined> {
  const c = await at.vault?.get(at.url);
  return at.vault &&
    c?.refreshToken &&
    at.now() >= (c.expiresAt ?? Number.POSITIVE_INFINITY)
    ? at.vault.renew(at, c)
    : c;
}

/**
 * The transport's fetch: requests to the server's own origin, with its token.
 * A token it does not take is refreshed and the request sent once more (a 401
 * refused it unread). `LoginNeeded` when that does not help and the server
 * says it wants a login. `login: false`: only the guard.
 */
export function authFetch(at: Access, login: boolean): FetchLike {
  const own = new URL(at.url).origin;
  const configured = Object.keys(at.headers).length > 0;
  return async (to, init) => {
    const c = login ? await freshen(at) : undefined;
    const { origin } = new URL(to);
    if (origin !== own && (configured || c))
      throw new StreamableHTTPError(
        307,
        `Redirect to ${origin} not followed: the server's headers and login go to its own origin only`,
      );
    const send = (with_: ServerCredentials | undefined) => {
      const headers = new Headers(init?.headers);
      if (with_) headers.set("authorization", `Bearer ${with_.accessToken}`);
      return fetch(to, { ...init, headers, redirect: "manual" });
    };
    let res = await send(c);
    if (!login || (res.status !== 401 && res.status !== 403)) return res;
    let used = c;
    if (res.status === 401 && c && at.vault) {
      const stored = await at.vault.get(at.url);
      if (stored && (stored.refreshToken || seenOf(stored) !== seenOf(c))) {
        const challenged = challengeOf(res);
        await res.body?.cancel();
        if (challenged) at.vault.challenges.set(at.url, challenged);
        used = await at.vault.renew(at, c);
        res = await send(used);
        if (res.status !== 401 && res.status !== 403) return res;
      }
    }
    const challenge = challengeOf(res);
    if (!challenge) return res;
    // Some answer 401 to everything: only one that a login can be made to needs one.
    if (!used && !(await discover(at, challenge).catch(() => null))) return res;
    await res.body?.cancel();
    at.vault?.challenges.set(at.url, challenge);
    const more = res.status === 403 && used !== undefined;
    throw new LoginNeeded(
      more
        ? `the login does not allow this${challenge.scope ? `; it needs: ${challenge.scope}` : ""}`
        : "the server needs a login",
      seenOf(used),
      more,
    );
  };
}

/**
 * The host's own requests to a server (`Agent.serverFetch`): to its origin
 * alone, with its configured headers over the host's, and with its token as
 * a connection sends it when `login`. What the server answers is the answer;
 * a login that is needed, or cannot be had for now, is a `ServerFetchError`.
 */
export function hostFetch(at: Access, login: boolean): ServerFetch {
  const send = authFetch(at, login);
  const own = new URL(at.url).origin;
  return async (url, init) => {
    const to = new URL(url, at.url);
    if (to.origin !== own)
      throw new ServerFetchError(
        "elsewhere",
        `${to.origin} is not the server's origin: its headers and login go to ${own} alone`,
      );
    const headers = new Headers(init?.headers);
    for (const [k, v] of Object.entries(at.headers)) headers.set(k, v);
    try {
      return await send(to.href, { ...init, headers });
    } catch (e) {
      if (e instanceof LoginNeeded)
        throw new ServerFetchError("needs_login", e.message);
      if (e instanceof LoginUnsettled)
        throw new ServerFetchError("unsettled", e.message);
      throw e;
    }
  };
}

// ---------------------------------------------------------------------------
// A person's side

/** What the server asks of who has no login. A ping: it opens no session where none is needed. */
async function probe(at: Access): Promise<Challenge | null> {
  const res = await plainFetch(at)(at.url, {
    method: "POST",
    headers: {
      "content-type": "application/json",
      accept: "application/json, text/event-stream",
    },
    body: JSON.stringify({ jsonrpc: "2.0", id: 0, method: "ping" }),
    redirect: "manual",
  });
  await res.body?.cancel();
  return res.status === 401 || res.status === 403 ? challengeOf(res) : null;
}

const words = (s: string | undefined) => (s ?? "").split(/\s+/).filter(Boolean);

const failedTo = (what: string, e: unknown) => {
  const code = refusalOf(e);
  return code === null
    ? new LoginError("failed", `${what}: ${reasonOf(e)}`)
    : new LoginError(
        "refused",
        `${what}: the authorization server refused (${code})`,
      );
};

/** What the browser was sent back with: an address, its query, or the code alone. */
function answerOf(given: string): { back: URLSearchParams; alone: boolean } {
  const text = given.trim();
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(text) && URL.canParse(text))
    return { back: new URL(text).searchParams, alone: false };
  if (/(?:^|[?&])(?:code|error)=/.test(text))
    return {
      back: new URLSearchParams(text.slice(text.indexOf("?") + 1)),
      alone: false,
    };
  return { back: new URLSearchParams(text ? { code: text } : {}), alone: true };
}

export interface BeginLogin {
  client?: OAuthClient | undefined;
  redirectUrl: string;
  clientName: string;
  loginMs: number;
}

/** Begin a login: a person asked for it. */
export async function beginLogin(
  at: Access & { vault: Vault },
  o: BeginLogin,
): Promise<LoginStart & { complete(given: string): Promise<void> }> {
  const { vault, url } = at;
  let found: Awaited<ReturnType<typeof discover>> = null;
  let challenge: Challenge | null;
  try {
    challenge = vault.challenges.get(url) ?? (await probe(at));
    if (challenge) found = await discover(at, challenge);
  } catch (e) {
    throw new LoginError(
      "failed",
      `the server cannot be asked: ${reasonOf(e)}`,
    );
  }
  if (!challenge || !found)
    throw new LoginError(
      "not_offered",
      "the server asks for no login, or for none that can be made here",
    );
  const { issuer, metadata, resource } = found;
  // What the host says; else what the server asks, on top of what was granted before.
  const had = await vault.get(url).catch(() => undefined);
  const scope =
    (o.client?.scopes
      ? [...o.client.scopes]
      : challenge.scope
        ? [...new Set([...words(had?.scope), ...words(challenge.scope)])]
        : (found.scopes ?? [])
    ).join(" ") || undefined;

  let client: ServerCredentials["client"];
  if (o.client?.clientId)
    client = {
      id: o.client.clientId,
      ...(o.client.clientSecret ? { secret: o.client.clientSecret } : {}),
    };
  else {
    if (!metadata.registration_endpoint)
      throw new LoginError(
        "no_client",
        "its authorization server registers no clients: a client registered with it beforehand is needed",
      );
    if (!secure(metadata.registration_endpoint))
      throw new LoginError("not_offered", "it registers clients in the open");
    try {
      const r = await registerClient(issuer, {
        metadata,
        clientMetadata: {
          client_name: o.clientName,
          redirect_uris: [o.redirectUrl],
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          token_endpoint_auth_method: "none",
        },
        ...(scope ? { scope } : {}),
        fetchFn: plainFetch(at),
      });
      client = {
        id: r.client_id,
        ...(r.client_secret ? { secret: r.client_secret } : {}),
        ...(r.token_endpoint_auth_method
          ? { method: r.token_endpoint_auth_method }
          : {}),
      };
    } catch (e) {
      throw failedTo("no client could be registered", e);
    }
  }

  const state = randomBytes(32).toString("base64url");
  const begun = await startAuthorization(issuer, {
    metadata,
    clientInformation: clientOf(client),
    redirectUrl: o.redirectUrl,
    ...(scope ? { scope } : {}),
    state,
    resource,
  }).catch(() => {
    throw new LoginError(
      "not_offered",
      "its authorization server does not do logins with a code and PKCE (S256)",
    );
  });

  let completing: Promise<void> | null = null;
  /** A code is good once: what it gave is kept until it is stored. */
  let granted: ServerCredentials | null = null;
  const keep = async (c: ServerCredentials) => {
    try {
      await vault.keep(url, c);
    } catch {
      throw new LoginError("failed", "the login could not be stored");
    }
    vault.challenges.delete(url);
  };
  const complete = async (given: string) => {
    if (granted) return keep(granted);
    const { back, alone } = answerOf(given);
    const code = back.get("code");
    const iss = back.get("iss");
    // An address says which login it is of; a code alone does not, and PKCE holds it to this one.
    if (
      (!alone && back.get("state") !== state) ||
      (iss !== null && iss !== metadata.issuer)
    )
      throw new LoginError("mismatch", "this is the answer to another login");
    if (back.has("error"))
      throw new LoginError(
        "refused",
        back.get("error") === "access_denied"
          ? "the login was refused"
          : "the authorization server did not log in",
      );
    if (!code) throw new LoginError("mismatch", "there is no code in it");
    let tokens: OAuthTokens;
    try {
      tokens = await exchangeAuthorization(issuer, {
        metadata,
        clientInformation: clientOf(client),
        authorizationCode: code,
        codeVerifier: begun.codeVerifier,
        redirectUri: o.redirectUrl,
        resource,
        fetchFn: plainFetch(at),
      });
    } catch (e) {
      throw failedTo("the code was not taken", e);
    }
    granted = credentialsOf(
      tokens,
      { issuer, client, resource, ...(scope ? { scope } : {}) },
      at.now(),
    );
    await keep(granted);
  };
  return {
    url: begun.authorizationUrl.href,
    state,
    expiresAt: at.now() + o.loginMs,
    complete(given) {
      completing ??= complete(given).finally(() => {
        completing = null;
      });
      return completing;
    },
  };
}
