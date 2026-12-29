/**
 * One MCP server's connection, for one agent or (in a pool) several: opened
 * when first needed, closed while idle, held back for a while after it
 * failed, its tool list kept up to date. What the tools are to an agent (its
 * names, policies, status) is `external.ts`'s.
 *
 * Whether a failed call may have run is read off the transport, not the
 * error: a server may answer with the very codes the SDK uses for a closed
 * connection and a timeout (`-32000`, `-32001`). So each `tools/call` is
 * followed from the send to its answer.
 *
 * A server that wants a login is told as such (`needs_login`), not as one
 * that failed; making it is a person's (`mcp-auth.ts`).
 *
 * Needs `@modelcontextprotocol/sdk`.
 */

import { createHash } from "node:crypto";
import { resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import {
  StreamableHTTPClientTransport,
  StreamableHTTPError,
} from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import {
  ErrorCode,
  McpError,
  PromptListChangedNotificationSchema,
  ResourceListChangedNotificationSchema,
  ToolListChangedNotificationSchema,
} from "@modelcontextprotocol/sdk/types.js";
import { maskTokens } from "@rien7/agent-tools";
import { kitDefaults } from "./defaults.ts";
import type { FormAnswer } from "./mcp-ask.ts";
import {
  type Access,
  authFetch,
  canonicalUrl,
  freshen,
  LoginNeeded,
  LoginUnsettled,
  maskAll,
  seenOf,
  type Vault,
} from "./mcp-auth.ts";
import type { McpContent } from "./mcp-content.ts";
import type { McpServerSpec } from "./types.ts";

export interface McpAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

/** A tool as its server lists it: what the kit reads of it, and keeps. */
export interface McpListedTool {
  name: string;
  title?: string;
  description?: string;
  inputSchema: Record<string, unknown>;
  annotations?: McpAnnotations & { title?: string };
}

/** A resource as its server lists it. */
export interface McpResource {
  uri: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
}

/** Resources whose URI is made from a template (RFC 6570). */
export interface McpResourceTemplate {
  uriTemplate: string;
  name: string;
  title?: string;
  description?: string;
  mimeType?: string;
}

/** A prompt as its server lists it. */
export interface McpPrompt {
  name: string;
  title?: string;
  description?: string;
  arguments?: readonly {
    name: string;
    description?: string;
    required?: boolean;
  }[];
}

/** What a server says it has. */
export interface McpListing {
  tools: readonly McpListedTool[];
  resources?: readonly McpResource[];
  templates?: readonly McpResourceTemplate[];
  prompts?: readonly McpPrompt[];
  /** How to use it (`initialize`), if it says. */
  instructions?: string;
}

/** How a server is started or reached. */
export interface McpLaunch {
  spec: McpServerSpec;
  /** A stdio server's working directory. Default: the process's. */
  cwd?: string;
  /** A server over HTTP that people may log in to, and where the logins are; no vault: the host gave none. Absent: a 401 is a failure like any other. */
  login?: { vault: Vault | null };
  /** The hash of what a person approved: this launch is of that alone. Absent: the host asks for no approval. */
  trusted?: string;
}

const sorted = (m: Readonly<Record<string, string>> | undefined) =>
  Object.entries(m ?? {}).sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));

/** Names one launch: the same command, arguments, environment and directory (or URL and headers). A server's own name is not part of it. */
export function launchHash({ spec, cwd }: McpLaunch): string {
  const launch =
    "command" in spec
      ? [
          "stdio",
          spec.command,
          spec.args ?? [],
          sorted(spec.env),
          resolve(cwd ?? "."),
        ]
      : ["http", spec.url, sorted(spec.headers)];
  return createHash("sha256").update(JSON.stringify(launch)).digest("hex");
}

/** Names one connection: the launch, whose logins it uses, and what was approved. */
const connectionKey = (launch: McpLaunch) =>
  `${launchHash(launch)} ${launch.login ? (launch.login.vault?.id ?? "none") : "off"} ${launch.trusted ?? ""}`;

/** Headers whose values are secrets. */
const SECRET_HEADER = /auth|token|key|secret|cookie/i;

/**
 * Whether a failed call may have run.
 * - `not_sent`: the request never went out, or the server refused it unread
 *   (its session is over, it wants a login).
 * - `may_have_run`: it went out, and no answer says what became of it.
 * - `server_error`: the server answered with a protocol error.
 */
export type McpDelivery = "not_sent" | "may_have_run" | "server_error";

/** A call that failed: what became of the request. */
export class McpCallError extends Error {
  constructor(
    message: string,
    readonly delivery: McpDelivery,
    readonly how: {
      /** No answer in time. */
      timedOut?: boolean;
      /** The connection is of no use any more: it was let go. */
      lost?: boolean;
      /** The server's protocol error code. */
      code?: number;
      /** When a connection is tried again (epoch milliseconds). */
      retryAt?: number;
      /** The server wants a login. */
      login?: boolean;
      /** What it would run is not approved: it was not started. */
      untrusted?: boolean;
    } = {},
  ) {
    super(message);
  }
}

const said = (e: unknown) => (e instanceof Error ? e.message : String(e));

/** The login stands in the way, not the server. */
const aboutLogin = (e: unknown): e is LoginNeeded | LoginUnsettled =>
  e instanceof LoginNeeded || e instanceof LoginUnsettled;

/** One `tools/call`, from its send to its answer. */
interface Followed {
  sent: boolean;
  /** The transport's own failure to send it. */
  refused?: { error: unknown };
  answered?: "result" | "error";
}

/** Follow the calls that go through a transport. Before the client is connected to it. */
function follow(transport: Transport) {
  const byParams = new WeakMap<object, Followed>();
  const byId = new Map<string | number, Followed>();
  /** A call went out that nobody was following: nothing is known of any. */
  let blind = false;
  const send = transport.send.bind(transport);
  transport.send = async (message, options) => {
    let call: Followed | undefined;
    if (
      "method" in message &&
      message.method === "tools/call" &&
      "id" in message
    ) {
      call = message.params && byParams.get(message.params);
      if (call) {
        call.sent = true;
        byId.set(message.id, call);
      } else blind = true;
    }
    try {
      await send(message, options);
    } catch (error) {
      if (call) call.refused = { error };
      throw error;
    }
  };
  transport.onmessage = (message) => {
    if ("method" in message || !("id" in message)) return;
    if (message.id === undefined) return;
    const call = byId.get(message.id);
    if (!call) return;
    byId.delete(message.id);
    call.answered = "error" in message ? "error" : "result";
  };
  return {
    of(params: object): Followed {
      const call: Followed = { sent: false };
      byParams.set(params, call);
      return call;
    },
    blind: () => blind,
  };
}

/** Error codes of a socket that was never connected: nothing was sent. Node's, undici's and Bun's. */
const NOT_CONNECTED = new Set([
  "ECONNREFUSED",
  "ENOTFOUND",
  "EAI_AGAIN",
  "UND_ERR_CONNECT_TIMEOUT",
  "ConnectionRefused",
  "FailedToOpenSocket",
]);
const neverConnected = (e: unknown): boolean => {
  for (let x = e, n = 0; x && typeof x === "object" && n < 5; n++) {
    const { code, cause } = x as { code?: unknown; cause?: unknown };
    if (typeof code === "string" && NOT_CONNECTED.has(code)) return true;
    x = cause;
  }
  return false;
};

/** An open connection. */
interface Conn {
  client: Client;
  transport: Transport;
  calls: ReturnType<typeof follow>;
}

function failureOf(e: unknown, call: Followed, conn: Conn): McpCallError {
  const code = e instanceof McpError ? e.code : undefined;
  if (call.answered === "error")
    return new McpCallError(said(e), "server_error", {
      ...(code === undefined ? {} : { code }),
    });
  // It ran, and the client would not take its answer (not what its output schema says).
  if (call.answered === "result")
    return new McpCallError(said(e), "may_have_run");
  if (!call.sent)
    return new McpCallError(
      said(e),
      conn.calls.blind() ? "may_have_run" : "not_sent",
      // Without a transport the client was closed under it; else the client itself refused the call.
      { lost: conn.client.transport === undefined },
    );
  if (call.refused) {
    const { error } = call.refused;
    // A stdio transport refuses only what it did not write.
    if (!(conn.transport instanceof StreamableHTTPClientTransport))
      return new McpCallError(said(e), "not_sent", { lost: true });
    if (neverConnected(error))
      return new McpCallError(said(e), "not_sent", { lost: true });
    if (error instanceof StreamableHTTPError) {
      const status = error.code ?? -1;
      // The session is over: the server says so instead of reading the request.
      if (status === 404 && conn.transport.sessionId !== undefined)
        return new McpCallError(said(e), "not_sent", { lost: true });
      // A redirect that is not followed is a refusal too.
      if (status >= 300 && status < 500 && status !== 408)
        return new McpCallError(said(e), "server_error", { code: status });
    }
    return new McpCallError(said(e), "may_have_run");
  }
  return new McpCallError(said(e), "may_have_run", {
    timedOut: code === ErrorCode.RequestTimeout,
  });
}

export type LinkEvent =
  | { kind: "connected"; again: boolean; ms: number }
  /** It went away by itself. */
  | { kind: "closed" }
  /** Closed after nothing used it for a while. */
  | { kind: "idle" }
  | { kind: "connect_failed"; error: string; retryAt: number }
  /** It wants a login, or a call needs more than the login there is allows (it is connected still). */
  | { kind: "needs_login"; message: string }
  /** A person logged in to it, or out. */
  | { kind: "logged_in" | "logged_out" };

/** An agent's side of a connection. */
export interface LinkUser {
  event(e: LinkEvent): void;
  /** The server's list, as just read. Told before `connected`. */
  listing(l: McpListing): void;
  /** The server wants something of a person, during a call of this user's and of nobody else's. Absent: declined. */
  ask?(params: unknown, signal: AbortSignal): Promise<FormAnswer>;
  stderr?(text: string): void;
}

export interface LinkOptions {
  /** After a connect failed, calls fail at once for this long. Default: kitDefaults.mcp.failFastMs. */
  failFastMs?: number;
  /** Closed after this long with no call in flight; `Infinity`: never. Default: kitDefaults.mcp.idleMs. */
  idleMs?: number;
  /** Epoch milliseconds. Default: `Date.now`. */
  now?: () => number;
}

/** An agent's hold on a connection, until it `leave`s. */
export interface McpLease {
  /** The server's list as last read here; undefined before the first connection. */
  listing(): McpListing | undefined;
  connected(): boolean;
  /** Connect if it is not. `force`: also while a failure holds tries back. */
  connect(force?: boolean): Promise<void>;
  /** Call a tool on the connection there is; it has to be connected. */
  call(
    name: string,
    input: Record<string, unknown>,
    /** `ended`: aborts when the call's time is up. */
    options: { signal: AbortSignal; ended: AbortSignal },
  ): Promise<Record<string, unknown>>;
  /** What a resource has in it, on the connection there is. */
  read(
    uri: string,
    options: ReadOptions,
  ): Promise<readonly Record<string, unknown>[]>;
  /** A prompt's messages, on the connection there is. */
  prompt(
    name: string,
    args: Readonly<Record<string, string>>,
    options: ReadOptions,
  ): Promise<readonly { role: string; content: McpContent }[]>;
  /** From now until `release`, a call is in flight: it is not closed as idle. */
  hold(key: unknown): void;
  release(key: unknown): void;
  /** Closes the connection when nobody else has it. */
  leave(): Promise<void>;
}

export interface ReadOptions {
  signal: AbortSignal;
  timeoutMs: number;
}

const MAX_TIMER = 2 ** 31 - 1;

/** Of an object, these keys, where they are strings. */
const texts = <K extends string>(o: Record<string, unknown>, ...keys: K[]) =>
  Object.fromEntries(
    keys.flatMap((k) => (typeof o[k] === "string" ? [[k, o[k]]] : [])),
  ) as Partial<Record<K, string>>;

/** The pages of a list, up to `kitDefaults.mcp.listMax` items; none where the server fails to give them. */
async function listed<T>(
  page: (cursor?: string) => Promise<{ items: T[]; next?: string | undefined }>,
): Promise<T[]> {
  const out: T[] = [];
  const max = kitDefaults.mcp.listMax;
  try {
    let cursor: string | undefined;
    // A server that gives empty pages for ever is not read for ever.
    for (let n = 0; n < max && out.length < max; n++) {
      const { items, next } = await page(cursor);
      out.push(...items);
      if (!next) break;
      cursor = next;
    }
  } catch {
    // Its tools are what the connection is for: they are not lost with these.
  }
  return out.slice(0, max);
}

/** A server's connection, shared by whoever joins it. */
class Link {
  private readonly users = new Map<LinkUser, Set<unknown>>();
  private readonly now: () => number;
  private readonly idleMs: number;
  private readonly failFastMs: number;
  private current: Conn | null = null;
  private connecting: Promise<void> | null = null;
  /** The one being connected: closing ends it too. */
  private opening: Conn | null = null;
  /** `seen`: it was for want of a login, and which token it would not take. */
  private failed: { error: string; retryAt: number; seen?: string } | null =
    null;
  /** Null: over stdio. */
  private readonly access: Access | null;
  private readonly secrets: readonly string[];
  private readonly unwatch: () => void = () => undefined;
  /** Another login than the connection was made with is there: it is closed once no call is in flight. */
  private stale = false;
  private listed: McpListing | undefined;
  private connectedBefore = false;
  private closed = false;
  private usedAt = 0;
  private idle: ReturnType<typeof setTimeout> | null = null;
  private relist: ReturnType<typeof setTimeout> | null = null;
  /** The calls that are out, and whose each is. */
  private readonly out = new Map<object, { user: LinkUser; conn: Conn }>();

  constructor(
    private readonly launch: McpLaunch,
    private readonly onEmpty: () => void,
    /** Whether anyone may want a stdio server's stderr. */
    private readonly piped: boolean,
    o: LinkOptions,
  ) {
    this.now = o.now ?? Date.now;
    this.idleMs = o.idleMs ?? kitDefaults.mcp.idleMs;
    this.failFastMs = o.failFastMs ?? kitDefaults.mcp.failFastMs;
    const { spec, login } = launch;
    const headers = "url" in spec ? (spec.headers ?? {}) : {};
    this.secrets = Object.entries(headers).flatMap(([k, v]) =>
      SECRET_HEADER.test(k) ? [v, ...v.split(/\s+/).slice(1)] : [],
    );
    this.access =
      "url" in spec
        ? {
            url: canonicalUrl(spec.url),
            headers,
            vault: login?.vault ?? null,
            now: this.now,
          }
        : null;
    if (this.access?.vault)
      this.unwatch = this.access.vault.watch(this.access.url, (what) => {
        this.failed = null;
        // Its token is read at each request: calls in flight may end on a new login, not on none.
        if (what === "logout") this.letGo();
        else {
          this.stale = this.current !== null;
          this.replaced();
        }
        const kind = what === "login" ? "logged_in" : "logged_out";
        this.tell((u) => u.event({ kind }));
      });
  }

  /** An error's text, without the secrets this connection knows. */
  private text(e: unknown): string {
    const known = maskAll(said(e), this.secrets);
    return maskTokens(this.access?.vault?.mask(known) ?? known);
  }

  /** Close it, and say nothing. */
  private letGo() {
    const conn = this.current;
    this.current = null;
    this.stale = false;
    void conn?.client.close().catch(() => undefined);
  }

  /** Let go of one made with another login, once nothing is in flight on it. */
  private replaced(): boolean {
    if (!this.stale || this.busy()) return false;
    this.letGo();
    return true;
  }

  /** It cannot be used for now: say why, and until when calls fail at once. */
  private refuse(e: unknown): McpCallError {
    const error = this.text(e);
    const retryAt = this.now() + this.failFastMs;
    const login = e instanceof LoginNeeded;
    if (!this.closed) {
      this.failed = { error, retryAt, ...(login ? { seen: e.seen } : {}) };
      this.tell((u) =>
        u.event(
          login
            ? { kind: "needs_login", message: error }
            : { kind: "connect_failed", error, retryAt },
        ),
      );
    }
    return new McpCallError(error, "not_sent", login ? { login } : { retryAt });
  }

  join(user: LinkUser): McpLease {
    const holds = new Set<unknown>();
    this.users.set(user, holds);
    return {
      listing: () => this.listed,
      connected: () => this.current !== null,
      connect: (force) => this.connect(force),
      call: (name, input, options) => this.call(user, name, input, options),
      read: (uri, o) =>
        this.ask(
          async (c, ro) => (await c.readResource({ uri }, ro)).contents,
          o,
        ),
      prompt: (name, args, o) =>
        this.ask(
          async (c, ro) =>
            (await c.getPrompt({ name, arguments: { ...args } }, ro))
              .messages as { role: string; content: McpContent }[],
          o,
        ),
      hold: (key) => {
        if (this.users.has(user)) holds.add(key);
      },
      release: (key) => {
        if (holds.delete(key)) this.used();
      },
      leave: async () => {
        if (!this.users.delete(user)) return;
        if (this.users.size > 0) return this.used();
        this.onEmpty();
        await this.close();
      },
    };
  }

  private tell(f: (u: LinkUser) => void) {
    for (const u of [...this.users.keys()])
      try {
        f(u);
      } catch {
        // One user does not change the connection, nor what the others hear.
      }
  }

  private open(): Conn {
    const { spec, cwd } = this.launch;
    let transport: Transport;
    if ("command" in spec) {
      const t = new StdioClientTransport({
        command: spec.command,
        args: [...(spec.args ?? [])],
        ...(spec.env ? { env: { ...spec.env } } : {}),
        ...(cwd ? { cwd } : {}),
        stderr: this.piped ? "pipe" : "ignore",
      });
      t.stderr?.on("data", (chunk: Buffer) => {
        const text = chunk.toString();
        this.tell((u) => u.stderr?.(text));
      });
      transport = t;
    } else
      transport = new StreamableHTTPClientTransport(new URL(spec.url), {
        requestInit: { headers: { ...(spec.headers ?? {}) } },
        ...(this.access
          ? { fetch: authFetch(this.access, this.launch.login !== undefined) }
          : {}),
      }) as Transport;
    const calls = follow(transport);
    const client = new Client(
      { name: "agent-kit", version: "0" },
      { capabilities: { elicitation: { form: {} } } },
    );
    const conn: Conn = { client, transport, calls };
    client.onclose = () => {
      if (this.current === conn) this.drop(conn);
    };
    const relist = () => {
      this.relist ??= setTimeout(() => {
        this.relist = null;
        if (this.current === conn) void this.list(conn).catch(() => undefined);
      }, kitDefaults.mcp.relistMs);
    };
    for (const changed of [
      ToolListChangedNotificationSchema,
      ResourceListChangedNotificationSchema,
      PromptListChangedNotificationSchema,
    ])
      client.setNotificationHandler(changed, relist);
    // Not by the client's own handler: it refuses what it does not know (URL mode, a `format`) before anyone could decline it.
    client.fallbackRequestHandler = async (request, { signal }) => {
      if (request.method !== "elicitation/create")
        throw new McpError(ErrorCode.MethodNotFound, "Method not found");
      return { ...(await this.asked(conn, request.params, signal)) };
    };
    return conn;
  }

  /** The server asks for something: of whoever has a call out on this connection, if that is one user. It is nobody else's to see. */
  private async asked(
    conn: Conn,
    params: unknown,
    signal: AbortSignal,
  ): Promise<FormAnswer> {
    const users = new Set<LinkUser>();
    for (const c of this.out.values()) if (c.conn === conn) users.add(c.user);
    const [user] = users;
    if (users.size !== 1 || !user?.ask) return { action: "decline" };
    return user.ask(params, signal);
  }

  /** Read the server's whole list and tell everyone. */
  private async list({ client }: Conn): Promise<void> {
    const tools: McpListedTool[] = [];
    const has = client.getServerCapabilities() ?? {};
    let cursor: string | undefined;
    do {
      const page = await client
        .listTools(cursor ? { cursor } : {})
        .catch((e) => {
          // One with resources or prompts alone may know nothing of tools.
          if (
            !has.tools &&
            e instanceof McpError &&
            e.code === ErrorCode.MethodNotFound
          )
            return { tools: [], nextCursor: undefined };
          throw e;
        });
      for (const t of page.tools)
        tools.push({
          name: t.name,
          ...(t.title === undefined ? {} : { title: t.title }),
          ...(t.description === undefined
            ? {}
            : { description: t.description }),
          inputSchema: t.inputSchema,
          ...(t.annotations
            ? { annotations: t.annotations as McpAnnotations }
            : {}),
        });
      cursor = page.nextCursor;
    } while (cursor);
    const at = (c?: string) => (c ? { cursor: c } : {});
    const [resources, templates, prompts] = await Promise.all([
      listed<McpResource>(async (c) => {
        if (!has.resources) return { items: [] };
        const p = await client.listResources(at(c));
        const items = p.resources.map((r) => ({
          uri: r.uri,
          name: r.name,
          ...texts(r, "title", "description", "mimeType"),
        }));
        return { items, next: p.nextCursor };
      }),
      listed<McpResourceTemplate>(async (c) => {
        if (!has.resources) return { items: [] };
        const p = await client.listResourceTemplates(at(c));
        const items = p.resourceTemplates.map((r) => ({
          uriTemplate: r.uriTemplate,
          name: r.name,
          ...texts(r, "title", "description", "mimeType"),
        }));
        return { items, next: p.nextCursor };
      }),
      listed<McpPrompt>(async (c) => {
        if (!has.prompts) return { items: [] };
        const p = await client.listPrompts(at(c));
        const items = p.prompts.map((r) => ({
          name: r.name,
          ...texts(r, "title", "description"),
          ...(r.arguments?.length
            ? {
                arguments: r.arguments.map((a) => ({
                  name: a.name,
                  ...texts(a, "description"),
                  ...(a.required ? { required: true } : {}),
                })),
              }
            : {}),
        }));
        return { items, next: p.nextCursor };
      }),
    ]);
    if (this.closed) return;
    const instructions = client.getInstructions()?.trim();
    const listing: McpListing = {
      tools,
      ...(resources.length ? { resources } : {}),
      ...(templates.length ? { templates } : {}),
      ...(prompts.length ? { prompts } : {}),
      ...(instructions ? { instructions } : {}),
    };
    this.listed = listing;
    this.tell((u) => u.listing(listing));
  }

  connect(force = false): Promise<void> {
    if (this.closed)
      return Promise.reject(
        new McpCallError("the connection is closed", "not_sent"),
      );
    if (this.current) return this.fresh(this.current);
    this.connecting ??= this.connectNow(force).finally(() => {
      this.connecting = null;
    });
    return this.connecting;
  }

  /** A token that is over is refreshed before a call goes out: what fails then was not sent. */
  private async fresh(conn: Conn): Promise<void> {
    const at = this.access;
    if (!at?.vault?.due(at.url, this.now())) return;
    try {
      await freshen(at);
    } catch (e) {
      if (this.current !== conn)
        throw new McpCallError(this.text(e), "not_sent", { lost: true });
      this.letGo();
      throw this.refuse(e);
    }
  }

  /** Whether there is another login than the one it would not take: made in another process, say. */
  private async otherLogin(seen: string): Promise<boolean> {
    const c = await this.access?.vault
      ?.get(this.access.url)
      .catch(() => undefined);
    return c !== undefined && seenOf(c) !== seen;
  }

  private async connectNow(force: boolean): Promise<void> {
    const failed = this.failed;
    if (!force && failed && this.now() < failed.retryAt) {
      if (failed.seen === undefined)
        throw new McpCallError(failed.error, "not_sent", {
          retryAt: failed.retryAt,
        });
      if (!(await this.otherLogin(failed.seen)))
        throw new McpCallError(failed.error, "not_sent", { login: true });
    }
    const began = Date.now();
    let conn: Conn | undefined;
    try {
      conn = this.open();
      this.opening = conn;
      await conn.client.connect(conn.transport);
      // Read each time: what changed while nothing was connected was told to nobody.
      await this.list(conn);
      // Gone again already, or nobody wants it any more.
      if (this.closed || !conn.client.transport)
        throw new Error("the connection is closed");
    } catch (e) {
      void conn?.client.close().catch(() => undefined);
      throw this.refuse(e);
    } finally {
      this.opening = null;
    }
    this.current = conn;
    this.stale = false;
    this.failed = null;
    const again = this.connectedBefore;
    this.connectedBefore = true;
    this.used();
    this.tell((u) =>
      u.event({ kind: "connected", again, ms: Date.now() - began }),
    );
  }

  /** A connection that is of no use any more. */
  private drop(conn: Conn) {
    if (this.current !== conn) return;
    this.current = null;
    void conn.client.close().catch(() => undefined);
    if (!this.closed) this.tell((u) => u.event({ kind: "closed" }));
  }

  /** Read something, which may be done again. `how.lost`: on a new connection. */
  private async ask<T>(
    f: (
      client: Client,
      o: { signal: AbortSignal; timeout: number },
    ) => Promise<T>,
    o: ReadOptions,
  ): Promise<T> {
    const conn = this.current;
    if (!conn)
      throw new McpCallError("not connected", "not_sent", { lost: true });
    try {
      return await f(conn.client, {
        signal: o.signal,
        timeout: Math.min(Math.max(1, o.timeoutMs), MAX_TIMER),
      });
    } catch (e) {
      if (aboutLogin(e)) throw this.unauthorized(conn, e);
      const over =
        e instanceof StreamableHTTPError &&
        e.code === 404 &&
        conn.transport instanceof StreamableHTTPClientTransport &&
        conn.transport.sessionId !== undefined;
      if (over || conn.client.transport === undefined || neverConnected(e)) {
        this.drop(conn);
        throw new McpCallError(this.text(e), "not_sent", { lost: true });
      }
      if (e instanceof McpError && e.code !== ErrorCode.RequestTimeout)
        throw new McpCallError(this.text(e), "server_error", { code: e.code });
      throw new McpCallError(this.text(e), "may_have_run", {
        timedOut: e instanceof McpError,
      });
    }
  }

  /** The login there is does not do: refused unread, or never sent. */
  private unauthorized(conn: Conn, why: LoginNeeded | LoginUnsettled) {
    if (why instanceof LoginNeeded && why.more) {
      const message = this.text(why);
      this.tell((u) => u.event({ kind: "needs_login", message }));
      return new McpCallError(message, "not_sent", { login: true });
    }
    // Another call has said so already.
    if (this.current !== conn)
      return new McpCallError(this.text(why), "not_sent", {
        login: why instanceof LoginNeeded,
      });
    this.letGo();
    return this.refuse(why);
  }

  private async call(
    user: LinkUser,
    name: string,
    input: Record<string, unknown>,
    o: { signal: AbortSignal; ended: AbortSignal },
  ): Promise<Record<string, unknown>> {
    const conn = this.current;
    if (!conn)
      throw new McpCallError("not connected", "not_sent", { lost: true });
    const params = { name, arguments: input };
    const call = conn.calls.of(params);
    this.out.set(call, { user, conn });
    try {
      return await conn.client.callTool(params, undefined, {
        signal: AbortSignal.any([o.signal, o.ended]),
        // Its time is `ended`'s to say: it stands still while a person is asked.
        timeout: MAX_TIMER,
      });
    } catch (e) {
      const why = call.refused?.error;
      if (aboutLogin(why)) throw this.unauthorized(conn, why);
      const failure = failureOf(e, call, conn);
      if (failure.how.lost) this.drop(conn);
      throw new McpCallError(this.text(e), failure.delivery, failure.how);
    } finally {
      this.out.delete(call);
    }
  }

  /** Something used it, or stopped to: it is idle from now, unless a call is in flight. */
  private used() {
    if (this.replaced()) this.tell((u) => u.event({ kind: "idle" }));
    this.usedAt = this.now();
    this.watch();
  }

  private busy = () => [...this.users.values()].some((h) => h.size > 0);

  private watch() {
    if (this.idle) clearTimeout(this.idle);
    this.idle = null;
    if (this.closed || !Number.isFinite(this.idleMs)) return;
    const left = this.usedAt + this.idleMs - this.now();
    this.idle = setTimeout(
      () => {
        this.idle = null;
        const conn = this.current;
        // The last call to end watches again.
        if (!conn || this.busy()) return;
        if (this.now() - this.usedAt < this.idleMs) return this.watch();
        this.current = null;
        void conn.client.close().catch(() => undefined);
        this.tell((u) => u.event({ kind: "idle" }));
      },
      Math.min(Math.max(1, left), MAX_TIMER),
    );
    (this.idle as { unref?: () => void }).unref?.();
  }

  private async close() {
    this.closed = true;
    this.unwatch();
    if (this.idle) clearTimeout(this.idle);
    if (this.relist) clearTimeout(this.relist);
    const conn = this.current ?? this.opening;
    this.current = null;
    await conn?.client.close();
  }
}

/** A connection of one's own. */
export const ownLink = (
  launch: McpLaunch,
  user: LinkUser,
  o: LinkOptions & { piped: boolean },
): McpLease => new Link(launch, () => undefined, o.piped, o).join(user);

/**
 * Connections several agents share: those whose servers are started the same
 * way (command, arguments, environment and working directory, or URL and
 * headers), and that have the same credential store, have one between them:
 * no login serves whoever has another store, or none. Where approval is
 * asked for (`trust`), it is of the same approved hash. It is closed when the last of them closes,
 * or while no agent calls it. A host makes one and gives it to `loadPlugin(s)`
 * and `mcpPlugin`; what each agent may do with the tools stays its own.
 */
export interface McpPool {
  /** For the kit: a user's hold on the connection of this launch. */
  join(launch: McpLaunch, user: LinkUser): McpLease;
}

export function mcpPool(o: LinkOptions = {}): McpPool {
  const links = new Map<string, Link>();
  return {
    join(launch, user) {
      const key = connectionKey(launch);
      let link = links.get(key);
      if (!link) {
        const made: Link = new Link(
          launch,
          () => {
            if (links.get(key) === made) links.delete(key);
          },
          // Who joins later may want it.
          true,
          o,
        );
        link = made;
        links.set(key, link);
      }
      return link.join(user);
    },
  };
}
