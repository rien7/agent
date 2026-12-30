/**
 * External capabilities: MCP servers whose tools the kit serves itself, and
 * plugins loaded from a directory in the common layout.
 *
 * An external MCP server's tools become kit tools: the kit connects to the
 * server as a client and serves each tool to the runtime through its own
 * pipeline, so tool policies, approvals, receipts and the journal apply to
 * them as to any other. Their effect is read off the server's annotations
 * (`readOnlyHint` → read, `destructiveHint` → destructive, else write); the
 * host's policy can say otherwise per tool. The server checks its own input.
 *
 * What it asks during a call goes to a person (`mcp-ask.ts`); its resources
 * are read by reference (`mcp-resources.ts`); its prompts are skills people
 * ask for (`mcp-prompts.ts`).
 *
 * A plugin directory (Agent Plugins; Claude's and Codex's are read too):
 *
 *     plugin.json                (or .claude-plugin/plugin.json, .codex-plugin/plugin.json)
 *     skills/<name>/SKILL.md     (and files beside it)
 *     mcp.json                   (or .mcp.json: { "mcpServers": { <server>: { command, args, env } | { url, headers, auth, oauth } } })
 *     INSTRUCTIONS.md
 *
 * Its skills are named `<plugin>-<name>`, its tools `<plugin>-<tool>` (with
 * more than one server, `<plugin>-<server>-<tool>`). The manifest can point
 * elsewhere: `skills` (a path or paths), `mcpServers` (a path or the servers
 * themselves), `instructions` (a path). In server specs `${PLUGIN_ROOT}`
 * (and `${CLAUDE_PLUGIN_ROOT}`) is the plugin's directory, `${PLUGIN_DATA}`
 * the host's `dataDir`; `${VAR}` and `${VAR:-default}` come from `env`.
 *
 * One part that is wrong is left out and listed (`Agent.plugins()`); the
 * rest load. What the host allows is its `PluginPolicy` (docs/plugins.md).
 *
 * Needs `@modelcontextprotocol/sdk` for the servers.
 */

import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { basename, isAbsolute, join, relative, resolve } from "node:path";
import { ErrorCode, McpError } from "@modelcontextprotocol/sdk/types.js";
import { oneLine } from "@rien7/agent-inbox";
import {
  callClock,
  check,
  DEFAULT_TIMEOUT_MS,
  DESCRIPTION_MAX,
  type Effect,
  fail,
  holdWhen,
  MASK,
  maskTokens,
  ok,
  type Tool,
  type ToolContext,
  ToolFailure,
  type ToolPart,
  type ToolPolicy,
  type ToolResult,
} from "@rien7/agent-tools";
import type { CredentialStore } from "./credentials.ts";
import { kitDefaults } from "./defaults.ts";
import { type FormEvent, formAsker } from "./mcp-ask.ts";
import {
  beginLogin,
  canonicalUrl,
  hostFetch,
  maskAll,
  vaultOf,
} from "./mcp-auth.ts";
import {
  type LinkOptions,
  type LinkUser,
  launchHash,
  type McpAnnotations,
  McpCallError,
  type McpDelivery,
  type McpLaunch,
  type McpLease,
  type McpListing,
  type McpPool,
  type McpPrompt,
  type McpResource,
  type McpResourceTemplate,
  ownLink,
  type ReadOptions,
} from "./mcp-connection.ts";
import { blockText, type McpContent } from "./mcp-content.ts";
import { mcpInput } from "./mcp-input.ts";
import { type PromptServer, promptSkills } from "./mcp-prompts.ts";
import { resourceKind, resourceRef } from "./mcp-refs.ts";
import { resourceResolver } from "./mcp-resources.ts";
import { hasField } from "./mounts.ts";
import {
  type PluginPolicy,
  type PluginTerms,
  pluginTerms,
  type ServerTerms,
} from "./plugin-policy.ts";
import type {
  LoginOptions,
  PartActions,
  PartFacts,
  PartReason,
} from "./plugin-status.ts";
import { combineSkills, type SkillMeta, type SkillSource } from "./skills.ts";
import { dirSkills } from "./skills-fs.ts";
import { TrustError, type TrustStore, type TrustSubject } from "./trust.ts";
import { type StdioSpec, subjectOf, trustOf } from "./trust-subject.ts";
import type {
  AgentPlugin,
  Approve,
  KeyValue,
  McpServerSpec,
  OAuthClient,
  PluginContext,
  PluginMounts,
  PluginParts,
  TurnScope,
} from "./types.ts";

export type { DeclineReason } from "./mcp-ask.ts";
export {
  type McpDelivery,
  type McpPool,
  type McpPrompt,
  type McpResource,
  type McpResourceTemplate,
  mcpPool,
} from "./mcp-connection.ts";
export type { McpContent } from "./mcp-content.ts";

/** How a server's connection is kept. */
export interface McpConnectionOptions
  extends Pick<LinkOptions, "failFastMs" | "idleMs"> {
  /**
   * Where servers' tool lists are kept (their tools and instructions, under a
   * hash of how the server is started; no environment or header values), so a
   * known server connects at its first call instead of at once. One store may
   * serve several agents.
   */
  cache?: KeyValue;
  /**
   * Share connections with whoever else has this pool (`mcpPool`), where the
   * server is started the same way. The pool's own `idleMs` and `failFastMs`
   * hold then, not those here. Default: a connection of its own.
   */
  pool?: McpPool;
  /**
   * Where people's logins (OAuth) to servers over HTTP are, by the server's
   * URL: one serves every agent with this store. Tokens are written nowhere
   * else. Without it nobody can log in; a server that wants it is
   * `needs_login` all the same.
   */
  credentials?: CredentialStore;
  /** How a person logs in (`Agent.login`). */
  login?: McpLoginOptions;
  /** How long a person has for the forms a server asks for during one call, all together. 0: every form is declined. Default: kitDefaults.mcp.formWaitMs. */
  formWaitMs?: number;
}

export interface McpLoginOptions {
  /** Where the person's browser is sent back to: the host's own address, which gives what it gets to `Agent.completeLogin`. Default: kitDefaults.mcp.redirectUrl, for the person to paste. */
  redirectUrl?: string;
  /** What to register as, where no client is given. Default: kitDefaults.mcp.clientName. */
  clientName?: string;
  /** A client registered beforehand, over the one in the server's own spec (`oauth`). */
  client?: (server: { name: string; url: string }) => OAuthClient | undefined;
  /** How long a login may take. Default: kitDefaults.mcp.loginMs. */
  loginMs?: number;
}

export interface McpToolsOptions extends McpConnectionOptions {
  /** Before each tool's name: `<prefix>-<tool>`. */
  prefix?: string;
  /** Effects by the server's tool name, over its annotations. */
  effects?: Readonly<Record<string, Effect>>;
  /** Only these of the server's tools (by its names). */
  only?: readonly string[];
  /** Whether to take a tool of the server's (by its name), besides `only`. */
  has?: (tool: string) => boolean;
  /** A tool's effect by its name, over `effects` and its annotations; undefined: theirs. */
  effectOf?: (tool: string) => Effect | undefined;
  /** A stdio server's working directory. */
  cwd?: string;
  /** False: no login for it, as in its spec. */
  auth?: false;
  timeoutMs?: number;
  /** Who is asked for the forms the server wants filled in during a call (`kind: "question"`, with `form`). Absent: every form is declined. */
  approve?: Approve;
  /** A stdio server's stderr, as it comes; without it, stderr is dropped. */
  onStderr?: (text: string) => void;
  /** What happened to the connection, as facts. */
  onEvent?: (event: McpEvent) => void;
  /** Epoch milliseconds. Default: `Date.now`. */
  now?: () => number;
}

/** What happened to a server's connection (`McpToolsOptions.onEvent`). */
export type McpEvent =
  | { kind: "connected"; server: string; tools: string[]; ms: number }
  /** The connection went away while open; the next call connects again. */
  | { kind: "closed"; server: string }
  /** Closed after no call for a while (`idleMs`); the next call connects again. */
  | { kind: "idle"; server: string }
  | { kind: "reconnected"; server: string; ms: number }
  /** A connect after the start failed; calls fail at once until `retryAt` (epoch milliseconds). */
  | {
      kind: "reconnect_failed";
      server: string;
      error: string;
      retryAt: number;
    }
  /** It wants a login, or a call needs more than the login there is allows: a person's to make (`Agent.login`). */
  | { kind: "needs_auth"; server: string; message: string }
  /** What it would run is not approved as it is now: it is not started, and its tools are gone. */
  | { kind: "needs_approval"; server: string }
  /** A person approved what it runs, or revoked that. */
  | { kind: "approved" | "revoked"; server: string }
  /** A person logged in to it, or out; the next call connects again. */
  | { kind: "logged_in" | "logged_out"; server: string }
  /** The server's tools are not what they were: their names now. */
  | { kind: "tools_changed"; server: string; tools: string[] }
  /** Its resources (or their templates), or its prompts, are not what they were: how many now. */
  | { kind: "resources_changed" | "prompts_changed"; server: string; n: number }
  /** During a call it asked for a form to be filled in; and what became of that. The fields' names, never what was entered. */
  | ({ server: string } & FormEvent)
  /** A stdio server wrote to stderr: how much. */
  | { kind: "stderr"; server: string; chars: number };

/** A server's tools as kit tools. */
export interface McpTools {
  readonly server: string;
  /** As the server last listed them: read it again after `tools_changed`. */
  readonly tools: readonly Tool<TurnScope>[];
  /** What the server says about how to use it (`initialize`), if anything. */
  readonly instructions?: string | undefined;
  /** Its resources, those by a template, and its prompts, as last listed. */
  readonly resources: readonly McpResource[];
  readonly templates: readonly McpResourceTemplate[];
  readonly prompts: readonly McpPrompt[];
  /** Those of `tools` whose schema cannot be used to check their input: any object is sent. */
  readonly unchecked: readonly string[];
  /** What a resource has in it, connecting if need be; null: it has none by this URI. */
  read(uri: string): Promise<readonly Record<string, unknown>[] | null>;
  /** A prompt's messages, connecting if need be. */
  prompt(
    name: string,
    args?: Readonly<Record<string, string>>,
  ): Promise<readonly { role: string; content: McpContent }[]>;
  /** Connect now if it is not connected, whatever failed before. Rejects when it cannot. */
  reconnect(): Promise<void>;
  close(): Promise<void>;
}

const TOOL_NAME = /[^A-Za-z0-9_-]/g;

const effectOf = (a: McpAnnotations | undefined): Effect =>
  a?.readOnlyHint ? "read" : a?.destructiveHint ? "destructive" : "write";

const resultOf = (
  r: Record<string, unknown>,
  refOf: ((uri: string) => string | undefined) | undefined,
) => {
  const content = (Array.isArray(r.content) ? r.content : []) as McpContent[];
  const texts: string[] = [];
  const parts: ToolPart[] = [];
  for (const c of content) {
    if (c.type === "text") texts.push(String(c.text));
    else if (c.type === "image")
      parts.push({
        kind: "image",
        data: String(c.data),
        mediaType: String(c.mimeType),
      });
    else texts.push(blockText(c, refOf));
  }
  // A server may give structured content alone: the model reads that.
  const text =
    texts.length === 0 && r.structuredContent !== undefined
      ? JSON.stringify(r.structuredContent)
      : texts.join("\n");
  // A tool's own error is for the model to read and correct.
  if (r.isError)
    return fail("internal", text || "the tool failed", { retry: "fix_input" });
  return ok(r.structuredContent ?? text, text, parts);
};

const tellOf =
  (o: McpToolsOptions) =>
  (e: McpEvent): void => {
    try {
      o.onEvent?.(e);
    } catch {
      // An observer does not change the connection.
    }
  };

/** What goes wrong with a call's text, for the model: the server's name, tokens masked. */
const messageOf = (e: unknown) =>
  maskTokens(e instanceof Error ? e.message : String(e));

/**
 * A failed call as the model reads it. `details.delivery` says whether it may
 * have run; what may have, and does harm done twice, is not to be repeated.
 */
function failedCall(
  server: string,
  tool: Pick<Tool<TurnScope>, "effect" | "idempotent">,
  e: McpCallError,
): ToolResult {
  const { delivery, how } = e;
  const details: {
    delivery: McpDelivery;
    code?: number;
    retryAt?: string;
    reason?: "needs_login" | "needs_approval";
  } = { delivery };
  if (how.code !== undefined) details.code = how.code;
  let text = `${server}: ${messageOf(e)}`;
  if (how.login)
    return fail(
      "unavailable",
      `${text}. A person has to log in through the host; until then calls fail`,
      { details: { ...details, reason: "needs_login" }, retry: "later" },
    );
  if (how.untrusted)
    return fail(
      "unavailable",
      `${text}. A person has to approve it through the host; until then it is not started`,
      { details: { ...details, reason: "needs_approval" }, retry: "later" },
    );
  if (delivery === "server_error")
    return fail("unavailable", text, {
      details,
      ...(how.code === ErrorCode.InvalidParams ? { retry: "fix_input" } : {}),
    });
  if (delivery === "not_sent") {
    if (how.retryAt !== undefined) {
      details.retryAt = new Date(how.retryAt).toISOString();
      text = `${server} cannot be reached: ${messageOf(e)}; it is tried again from ${details.retryAt}`;
    }
    return fail(how.timedOut ? "timeout" : "unavailable", text, { details });
  }
  const again = tool.effect === "read" || tool.idempotent === true;
  return fail(
    how.timedOut ? "timeout" : "unavailable",
    again
      ? text
      : `${text}. The call may have run: check its effect before doing it again`,
    { details, ...(again ? {} : { retry: "never" }) },
  );
}

/** `p`, or a failure when it takes longer than `ms` or `signal` aborts. What `p` does goes on. */
function inTime<T>(p: Promise<T>, ms: number, signal: AbortSignal): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  let stop: (() => void) | undefined;
  return Promise.race([
    p,
    new Promise<never>((_, reject) => {
      timer = setTimeout(
        () =>
          reject(
            new McpCallError("not connected in time", "not_sent", {
              timedOut: true,
            }),
          ),
        Math.max(1, ms),
      );
      stop = () => reject(signal.reason);
      if (signal.aborted) stop();
      else signal.addEventListener("abort", stop, { once: true });
    }),
  ]).finally(() => {
    clearTimeout(timer);
    if (stop) signal.removeEventListener("abort", stop);
  });
}

/** Reading a resource, as a call that failed. */
const READ = { effect: "read" } as const;

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** A kept list, or undefined for anything else. (`v: 1`, from an earlier version, says nothing of resources and prompts: the server is asked.) */
function keptListing(v: unknown): McpListing | undefined {
  if (!isRecord(v) || v.v !== 2) return undefined;
  const items = <T>(
    key: string,
    is: (x: Record<string, unknown>) => boolean,
  ) =>
    v[key] === undefined
      ? []
      : Array.isArray(v[key]) && v[key].every((x) => isRecord(x) && is(x))
        ? (v[key] as T[])
        : null;
  const named = (x: Record<string, unknown>) => typeof x.name === "string";
  const tools = items<McpListing["tools"][number]>(
    "tools",
    (t) => named(t) && isRecord(t.inputSchema),
  );
  const resources = items<McpResource>(
    "resources",
    (r) => named(r) && typeof r.uri === "string",
  );
  const templates = items<McpResourceTemplate>(
    "templates",
    (r) => named(r) && typeof r.uriTemplate === "string",
  );
  const prompts = items<McpPrompt>(
    "prompts",
    (p) =>
      named(p) &&
      (p.arguments === undefined ||
        (Array.isArray(p.arguments) &&
          p.arguments.every((a) => isRecord(a) && named(a)))),
  );
  if (!v.tools || !tools || !resources || !templates || !prompts)
    return undefined;
  return {
    tools,
    resources,
    templates,
    prompts,
    ...(typeof v.instructions === "string"
      ? { instructions: v.instructions }
      : {}),
  };
}

const SEVERITY: Record<Effect, number> = { read: 0, write: 1, destructive: 2 };

/** What a server answers when it has no resource by a URI: none found (`-32002`), no such parameter, no resources at all. */
const NONE = new Set<number>([
  -32002,
  ErrorCode.InvalidParams,
  ErrorCode.MethodNotFound,
]);

/** A value with these masked wherever they are in it. */
function veiled(v: unknown, secrets: ReadonlySet<string>): unknown {
  if (typeof v === "string") return maskAll(v, secrets);
  if (typeof v === "number") return secrets.has(String(v)) ? MASK : v;
  if (Array.isArray(v)) return v.map((x) => veiled(x, secrets));
  if (!isRecord(v)) return v;
  return Object.fromEntries(
    // What kind of content it is, and whose, is not what it says.
    Object.entries(v).map(([k, x]) => [
      k,
      k === "type" || k === "role" ? x : veiled(x, secrets),
    ]),
  );
}

/** A server as an agent has it, whether or not it could start yet. */
interface McpServer extends McpTools {
  /** Take its tools: as kept, else by connecting. Rejects when it cannot; it may be tried again. */
  start(): Promise<void>;
  started(): boolean;
  connected(): boolean;
  /** A call is on its way from now until `release`: held for a person, say. */
  hold(call: string): void;
  release(call: string): void;
  /** Close it once no call is in flight: at once, when none is. Resolves when it is closed. */
  retire(): Promise<void>;
  /** Absent: it has no login, or there is no store for one. */
  login?: PartActions["login"];
  logout?: PartActions["logout"];
  /** Absent: it is not over HTTP. */
  fetch?: PartActions["fetch"];
  /** Absent: it runs nothing here, or the host asks for no approval. */
  trust?: PartActions["trust"];
}

/** With a store, a stdio server is started only as a person approved it. `root`: the plugin's directory, whose files are part of that. */
interface Gated {
  trust?: TrustStore | undefined;
  root?: string | undefined;
  /** The reference one of its resources can be read by, where the agent can. `mount`: what the call was for. */
  refOf?: ((uri: string, mount?: string) => string | undefined) | undefined;
}

const hasHeader = (
  headers: Readonly<Record<string, string>> | undefined,
  name: string,
) => Object.keys(headers ?? {}).some((k) => k.toLowerCase() === name);

/** The host's client over the spec's: whole, never one's id with the other's secret. */
const clientFor = (
  spec: OAuthClient | undefined,
  host: OAuthClient | undefined,
): OAuthClient => {
  const scopes = host?.scopes ?? spec?.scopes;
  const { clientId, clientSecret } = (host?.clientId ? host : spec) ?? {};
  return {
    ...(clientId ? { clientId } : {}),
    ...(clientId && clientSecret ? { clientSecret } : {}),
    ...(scopes ? { scopes } : {}),
  };
};

function mcpServer(spec: McpServerSpec, o: McpToolsOptions & Gated): McpServer {
  /** What people entered in its forms that is not to be seen: masked in whatever comes from it. */
  const typed = new Set<string>();
  const veil = <T>(v: T): T => (typed.size ? (veiled(v, typed) as T) : v);
  const told = tellOf(o);
  // What it says, not the words of ours that are read by code.
  const tell = (e: McpEvent) =>
    told(
      "error" in e
        ? { ...e, error: veil(e.error) }
        : "message" in e
          ? { ...e, message: veil(e.message) }
          : e,
    );
  const veiledError = (e: McpCallError) =>
    new McpCallError(veil(e.message), e.delivery, e.how);
  const server = spec.name;
  const vault = o.credentials ? vaultOf(o.credentials) : null;
  // One that is given its authorization has no use for another.
  const http =
    "url" in spec &&
    spec.auth !== false &&
    o.auth !== false &&
    !hasHeader(spec.headers, "authorization")
      ? spec
      : null;
  const launch = {
    spec,
    ...(o.cwd ? { cwd: o.cwd } : {}),
    ...(http ? { login: { vault } } : {}),
  };
  const key = launchHash(launch);
  const { cache } = o;
  let started = false;
  let tools: Tool<TurnScope>[] = [];
  let unchecked: string[] = [];
  let instructions: string | undefined;
  let resources: readonly McpResource[] = [];
  let templates: readonly McpResourceTemplate[] = [];
  let prompts: readonly McpPrompt[] = [];
  /** What the store has. */
  let kept: string | undefined;
  let saving: Promise<void> = Promise.resolve();
  /** The first connection, told once the tools it brought are taken. */
  let first: { ms: number } | null = null;

  const save = (l: McpListing) => {
    if (!cache) return saving;
    const value = { v: 2, ...l };
    const text = JSON.stringify(value);
    if (text === kept) return saving;
    kept = text;
    saving = saving
      .then(() => cache.put(key, value))
      .catch(() => {
        // Not kept: the next start connects.
        kept = undefined;
      });
    return saving;
  };

  /** Take a list. `strict`: a tool that cannot be one fails it all; else it is left out. */
  const take = (l: McpListing, strict: boolean) => {
    const names = new Set<string>();
    const next: Tool<TurnScope>[] = [];
    const loose: string[] = [];
    for (const t of l.tools) {
      if (o.only && !o.only.includes(t.name)) continue;
      if (o.has && !o.has(t.name)) continue;
      try {
        const own = t.name.replace(TOOL_NAME, "_");
        const name = o.prefix ? `${o.prefix}-${own}` : own;
        if (names.has(name))
          throw new Error(`${server}: two tools are named ${name}`);
        const title = t.title ?? t.annotations?.title;
        const said = (t.description ?? "").trim() || title || t.name;
        const a = t.annotations;
        const { input, checked } = mcpInput(t.inputSchema);
        const tool: Tool<TurnScope> = check<TurnScope>({
          name,
          ...(title ? { title } : {}),
          description: cut(said, DESCRIPTION_MAX),
          input,
          effect: o.effectOf?.(t.name) ?? o.effects?.[t.name] ?? effectOf(a),
          ...(a?.idempotentHint ? { idempotent: true } : {}),
          ...(a?.openWorldHint === false ? {} : { external: true }),
          // The call has a limit of its own, which knows whether it was sent.
          timeoutMs: limit + kitDefaults.mcp.timeoutGraceMs,
          run: (input, ctx) => run(tool, t.name, input, ctx),
        });
        names.add(name);
        next.push(tool);
        if (!checked) loose.push(name);
      } catch (e) {
        if (strict) throw e;
      }
    }
    tools = next;
    unchecked = loose;
    instructions = l.instructions;
    resources = l.resources ?? [];
    templates = l.templates ?? [];
    prompts = l.prompts ?? [];
  };

  /** Nothing of it: not what it lists either. */
  const forget = () => {
    tools = [];
    unchecked = [];
    instructions = undefined;
    resources = [];
    templates = [];
    prompts = [];
  };

  const limit = o.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const forms = formAsker({
    server,
    approve: o.approve,
    waitMs: o.formWaitMs ?? kitDefaults.mcp.formWaitMs,
    tell: (e) => tell({ server, ...e }),
    secret: (value) => typed.add(value),
  });

  const user: LinkUser = {
    listing(l) {
      if (!started) return;
      const now = () =>
        [[shapes(tools), instructions], [resources, templates], prompts].map(
          (x) => JSON.stringify(x),
        );
      const before = now();
      take(l, false);
      void save(l);
      const [t, r, p] = now().map((x, i) => x !== before[i]);
      // First, so that whoever hears of the tools has these too.
      if (r)
        tell({
          kind: "resources_changed",
          server,
          n: resources.length + templates.length,
        });
      if (p) tell({ kind: "prompts_changed", server, n: prompts.length });
      if (t) tell({ kind: "tools_changed", server, tools: names() });
    },
    ask: (params, signal) => forms.ask(params, signal),
    event(e) {
      if (e.kind === "connected") {
        if (!started) first = { ms: e.ms };
        else if (e.again) tell({ kind: "reconnected", server, ms: e.ms });
        else tell({ kind: "connected", server, tools: names(), ms: e.ms });
      } else if (e.kind === "needs_login")
        tell({ kind: "needs_auth", server, message: e.message });
      else if (e.kind === "logged_in" || e.kind === "logged_out")
        tell({ kind: e.kind, server });
      else if (!started) return;
      else if (e.kind === "connect_failed")
        tell({
          kind: "reconnect_failed",
          server,
          error: e.error,
          retryAt: e.retryAt,
        });
      else tell({ kind: e.kind, server });
    },
    ...(o.onStderr || o.onEvent
      ? {
          stderr: (text: string) => {
            o.onStderr?.(veil(text));
            tell({ kind: "stderr", server, chars: text.length });
          },
        }
      : {}),
  };
  const joined = (l: McpLaunch): McpLease =>
    o.pool?.join(l, user) ??
    ownLink(l, user, {
      piped: user.stderr !== undefined,
      ...(o.failFastMs === undefined ? {} : { failFastMs: o.failFastMs }),
      ...(o.idleMs === undefined ? {} : { idleMs: o.idleMs }),
      ...(o.now ? { now: o.now } : {}),
    });
  const gate =
    o.trust && "command" in spec ? { spec, trust: trustOf(o.trust) } : null;
  /** Its connection. Behind a gate: null until what it runs is found to be approved. */
  let lease: McpLease | null = gate ? null : joined(launch);
  /** What was approved of what `lease` runs. */
  let approved: string | null = null;
  /** What was last found not to be. */
  let refused: string | null = null;
  /** The calls in flight: also of the next lease. */
  const holds = new Set<unknown>();
  const hold = (call: unknown) => {
    holds.add(call);
    lease?.hold(call);
  };
  /** Set once it is to close after its calls. */
  let retired: (() => void) | undefined;
  const release = (call: unknown) => {
    holds.delete(call);
    lease?.release(call);
    if (holds.size === 0) retired?.();
  };
  const close = async () => {
    closed = true;
    unwatch?.();
    await saving;
    await lease?.leave();
  };
  let closed = false;
  /** Counts what people approved and revoked: what was found out before that is of the past. */
  let acts = 0;
  /** Why a connection that was good is not any more. */
  const ended = () =>
    closed
      ? new McpCallError("the connection is closed", "not_sent")
      : new McpCallError("what it runs is not approved", "not_sent", {
          untrusted: true,
        });

  const subject = (of: StdioSpec) =>
    subjectOf(of, { cwd: o.cwd, root: o.root });

  /** Stop it, and have nothing of it. */
  const withdraw = () => {
    void lease?.leave().catch(() => undefined);
    lease = null;
    approved = null;
    started = false;
    forget();
  };

  /** Its connection, if it may be used. What it runs is read again whenever it would be started. */
  async function enter(): Promise<McpLease> {
    if (!gate) return lease as McpLease;
    for (;;) {
      if (closed) throw ended();
      if (lease?.connected()) return lease;
      const began = acts;
      let runs: TrustSubject;
      let may: boolean;
      try {
        runs = await subject(gate.spec);
        may = await gate.trust.approved(runs.hash);
      } catch {
        // Not known is not approved, and no one is asked for what cannot be read.
        const error = "it cannot be told whether what it runs is approved";
        if (started)
          tell({
            kind: "reconnect_failed",
            server,
            error,
            retryAt: (o.now ?? Date.now)(),
          });
        throw new McpCallError(error, "not_sent");
      }
      if (closed || acts !== began) continue;
      const { hash } = runs;
      if (!may) {
        withdraw();
        refused = hash;
        tell({ kind: "needs_approval", server });
        throw ended();
      }
      refused = null;
      if (lease && approved === hash) return lease;
      void lease?.leave().catch(() => undefined);
      approved = hash;
      // What was looked at is what is run: the program as it was found.
      lease = joined({
        spec: { ...gate.spec, command: runs.command },
        cwd: runs.cwd,
        trusted: hash,
      });
      for (const call of holds) lease.hold(call);
      return lease;
    }
  }
  let entering: Promise<McpLease> | null = null;
  const entered = () => {
    entering ??= enter().finally(() => {
      entering = null;
    });
    return entering;
  };
  const connect = async (force = false) => {
    const l = await entered();
    try {
      await l.connect(force);
    } catch (e) {
      throw l === lease ? e : ended();
    }
    // In a pool it may go on for others.
    if (l !== lease) throw ended();
    return l;
  };

  const unwatch = gate?.trust.watch((hash, what) => {
    acts++;
    if (what === "revoked") {
      if (hash !== approved) return;
      withdraw();
      refused = hash;
      tell({ kind: "revoked", server });
      return;
    }
    const mine = () => {
      if (refused === null || closed) return;
      refused = null;
      tell({ kind: "approved", server });
    };
    if (refused === hash) mine();
    // What it runs may have changed since it was refused.
    else if (refused !== null)
      void subject(gate.spec).then(
        (now) => {
          if (now.hash === hash) mine();
        },
        () => undefined,
      );
  });
  const asTrust = async <A>(what: string, f: () => Promise<A>): Promise<A> => {
    try {
      return await f();
    } catch (e) {
      if (e instanceof TrustError) throw e;
      throw new TrustError("failed", what);
    }
  };
  const names = () => tools.map((t) => t.name);

  /** The call as it was judged may not be the call it is now: the list was read again since. */
  const changed = (judged: Tool<TurnScope>): string | null => {
    const now = tools.find((t) => t.name === judged.name);
    if (!now) return "it no longer has this tool";
    return SEVERITY[now.effect] > SEVERITY[judged.effect] ||
      (now.external && !judged.external)
      ? "the tool does more than it said before; call it again to have it judged as it is now"
      : null;
  };

  async function run(
    tool: Tool<TurnScope>,
    name: string,
    input: Record<string, unknown>,
    { signal, scope, call, pause }: ToolContext<TurnScope>,
  ): Promise<ToolResult> {
    const held = {};
    hold(held);
    const late = new AbortController();
    const clock = callClock(limit, () =>
      late.abort(new McpError(ErrorCode.RequestTimeout, "Request timed out")),
    );
    const out: { leave?: () => void } = {};
    let sent = false;
    try {
      for (let again = false; ; again = true)
        try {
          const l = await inTime(connect(), clock.left(), signal);
          const why = changed(tool);
          if (why)
            return fail("unavailable", `${server}: ${why}`, {
              details: { delivery: "not_sent" },
            });
          sent = true;
          // From here on it may ask a person something; its time, and the call path's, stands still while it does.
          out.leave = forms.enter({
            id: call.id,
            tool: tool.name,
            scope,
            pause: () => {
              const both = [clock.pause(), pause?.()];
              return () => {
                for (const resume of both) resume?.();
              };
            },
          });
          const r = await l.call(name, input, { signal, ended: late.signal });
          const { refOf } = o;
          return resultOf(veil(r), refOf && ((uri) => refOf(uri, scope.mount)));
        } catch (e) {
          out.leave?.();
          if (!(e instanceof McpCallError)) throw e;
          if (e.delivery === "not_sent") sent = false;
          if (signal.aborted) throw e;
          // It never went out: once more, on a new connection.
          if (!again && e.delivery === "not_sent" && e.how.lost) continue;
          return failedCall(server, tool, veiledError(e));
        }
    } catch (e) {
      // Cancelled after it went out: whoever keeps receipts has to know.
      if (signal.aborted && sent)
        return fail("cancelled", "the call was cancelled", {
          details: { delivery: "may_have_run" },
        });
      throw e;
    } finally {
      out.leave?.();
      clock.stop();
      release(held);
    }
  }

  /** Read something of it, connecting if need be. That may be done twice. */
  async function reading<T>(
    f: (l: McpLease, o: ReadOptions) => Promise<T>,
  ): Promise<T> {
    const held = {};
    hold(held);
    const until = Date.now() + Math.min(limit, kitDefaults.mcp.readMs);
    const left = () => until - Date.now();
    const { signal } = new AbortController();
    try {
      for (let again = false; ; again = true)
        try {
          const l = await inTime(connect(), left(), signal);
          return veil(await f(l, { signal, timeoutMs: left() }));
        } catch (e) {
          if (!again && e instanceof McpCallError && e.how.lost) continue;
          throw e;
        }
    } finally {
      release(held);
    }
  }

  async function start() {
    if (started) return;
    first = null;
    // Before anything is said of its tools, what is kept of them too.
    const mine = await entered();
    let l = mine.listing();
    if (!l && cache)
      try {
        const v = await cache.get(key);
        l = keptListing(v);
        if (l) {
          take(l, true);
          kept = JSON.stringify(v);
        }
      } catch {
        // A store that fails, or a list that is no good, is none.
        l = undefined;
      }
    if (!l)
      try {
        await mine.connect(true);
      } catch (e) {
        throw mine === lease ? e : ended();
      }
    const fresh = mine.listing();
    if (fresh) {
      take(fresh, true);
      await save(fresh);
    }
    if (mine !== lease) {
      // Not approved any more, or closed: nothing of it stays.
      forget();
      throw ended();
    }
    started = true;
    const connected = first as { ms: number } | null;
    if (connected)
      tell({
        kind: "connected",
        server,
        tools: names(),
        ms: connected.ms,
      });
  }

  const { login: how } = o;
  const at =
    http && vault
      ? {
          url: canonicalUrl(http.url),
          headers: http.headers ?? {},
          vault,
          now: o.now ?? Date.now,
        }
      : null;
  return {
    ...(http && at
      ? {
          login: ({ redirectUrl }) =>
            beginLogin(at, {
              client: clientFor(
                http.oauth,
                how?.client?.({ name: http.name, url: http.url }),
              ),
              redirectUrl:
                redirectUrl ?? how?.redirectUrl ?? kitDefaults.mcp.redirectUrl,
              clientName: how?.clientName ?? kitDefaults.mcp.clientName,
              loginMs: how?.loginMs ?? kitDefaults.mcp.loginMs,
            }),
          logout: () => at.vault.forget(at.url),
        }
      : {}),
    ...("url" in spec
      ? {
          // Its token only where it has a login; its headers as it is configured.
          fetch: hostFetch(
            {
              url: canonicalUrl(spec.url),
              headers: spec.headers ?? {},
              vault: at ? vault : null,
              now: o.now ?? Date.now,
            },
            at !== null,
          ),
        }
      : {}),
    ...(gate
      ? {
          trust: {
            subject: () =>
              asTrust("what it runs cannot be read", () => subject(gate.spec)),
            approve: ({ hash, by }) =>
              asTrust("the approval could not be made", async () => {
                const now = await subject(gate.spec);
                if (now.hash !== hash)
                  throw new TrustError(
                    "changed",
                    "what it runs is not what was seen: look at it again",
                  );
                if (refused !== null) refused = hash;
                await gate.trust.approve(hash, by, (o.now ?? Date.now)());
              }),
            revoke: () =>
              asTrust("the approval could not be revoked", async () => {
                // What runs may be of files that are other ones by now.
                const now = await subject(gate.spec).catch(() => null);
                await gate.trust.revoke(
                  [approved, now?.hash].filter((h) => typeof h === "string"),
                );
              }),
          },
        }
      : {}),
    server,
    get tools() {
      return tools;
    },
    get instructions() {
      return instructions;
    },
    get resources() {
      return resources;
    },
    get templates() {
      return templates;
    },
    get prompts() {
      return prompts;
    },
    get unchecked() {
      return unchecked;
    },
    read: (uri) =>
      reading((l, ro) => l.read(uri, ro)).catch((e) => {
        if (!(e instanceof McpCallError)) throw e;
        if (NONE.has(e.how.code ?? 0)) return null;
        throw veiledError(e);
      }),
    prompt: (name, args = {}) =>
      reading((l, ro) => l.prompt(name, args, ro)).catch((e) => {
        throw e instanceof McpCallError ? veiledError(e) : e;
      }),
    start,
    started: () => started,
    connected: () => lease?.connected() ?? false,
    hold,
    release,
    async reconnect() {
      if (!started) await start();
      await connect(true);
    },
    async retire() {
      if (holds.size > 0)
        await new Promise<void>((done) => {
          retired = done;
        });
      await close();
    },
    close,
  };
}

/** What a tool is to whoever sees it: when this changes, the tools did. */
const shapes = (tools: readonly Tool<TurnScope>[]) =>
  tools.map((t) => [
    t.name,
    t.title,
    t.description,
    t.input.json(),
    t.effect,
    t.idempotent,
    t.external,
  ]);

/**
 * An MCP server's tools as kit tools. With a `cache` that knows the server
 * it is not connected to until the first call; without, it is now, and this
 * rejects when it cannot be.
 *
 * It is connected to again at the next call after it went away, or was
 * closed for being idle (`idleMs`); after a connect failed, calls fail at
 * once for `failFastMs`. A call that never went out is sent once more on a
 * new connection. One that may have run is not: its failure says so
 * (`details.delivery`).
 */
export async function connectMcp(
  spec: McpServerSpec,
  o: McpToolsOptions = {},
): Promise<McpTools> {
  const s = mcpServer(spec, o);
  try {
    await s.start();
  } catch (e) {
    await s.close();
    throw e;
  }
  return s;
}

export interface McpPluginOptions extends McpConnectionOptions {
  /** Effects by server name, then the server's tool name: a policy layer (`ServerPolicy.effects`). */
  effects?: Readonly<Record<string, Readonly<Record<string, Effect>>>>;
  /** A policy layer for every server (`ServerPolicy.timeoutMs`). */
  timeoutMs?: number;
  /** What the host allows, in layers: each field at the strictest value any sets. */
  policy?: PolicyOption;
  /**
   * Start a stdio server only once a person approved what it runs
   * (`Agent.trust`): the program, arguments, working directory, environment,
   * and the files of the plugin's directory that these name. Until then it
   * is `needs_approval`, with no tools. A host that loads directories it
   * does not control should give one. Without it, every server is started.
   */
  trust?: TrustStore;
  /** A stdio server's stderr, as it comes; without it, stderr is dropped. */
  onStderr?: (server: string, text: string) => void;
  /**
   * Of a plugin used by mount point (`Mounts`): a server as it is started
   * for one (its name stays); undefined: as in `servers`. Mount points whose
   * server is started the same way have one connection between them. Read
   * when the mount points change, and at `Agent.mountsChanged`.
   */
  mountSpec?: (
    server: McpServerSpec,
    mount: string,
  ) => McpServerSpec | undefined;
}

/** A plugin's policy layers, or a function of the plugin's name giving them. */
export type PolicyOption =
  | PluginPolicy
  | readonly PluginPolicy[]
  | ((plugin: string) => PluginPolicy | readonly PluginPolicy[] | undefined);

/** A part as it is known before an agent is assembled, with its id. */
export type KnownPart = PartFacts & { id: string };

/**
 * A plugin serving MCP servers' tools through the kit, each named
 * `<server>-<tool>`. Each agent it is installed on connects on its own, or
 * shares connections with others (`pool`); to a server whose tools it knows
 * (`cache`; default: the plugin's own storage) at its first call. A server
 * that cannot connect is listed as `failed` (`Agent.plugins`); the others
 * serve their tools.
 */
export function mcpPlugin(
  name: string,
  servers: readonly McpServerSpec[],
  o: McpPluginOptions = {},
): AgentPlugin {
  const terms = termsOf(name, o);
  return {
    name,
    runs: true,
    async setup(ctx) {
      const say = sayOf(ctx);
      if (!terms.enabled) {
        for (const s of servers)
          say(`server:${s.name}`, {
            kind: "mcp",
            name: s.name,
            state: "off",
            reason: "policy",
          });
        return {};
      }
      return served(
        servers.map((spec) => {
          const own = { spec };
          return {
            name: spec.name,
            prefix: spec.name,
            at: async (mount?: string) => {
              const its =
                mount === undefined ? undefined : o.mountSpec?.(spec, mount);
              return its ? { spec: { ...its, name: spec.name } } : own;
            },
          };
        }),
        terms,
        o,
        ctx,
      );
    },
  };
}

/** The legacy options as one more policy layer, then the host's. */
function termsOf(plugin: string, o: McpPluginOptions): PluginTerms {
  const given =
    typeof o.policy === "function" ? o.policy(plugin) : (o.policy ?? []);
  const layers: PluginPolicy[] = Array.isArray(given)
    ? [...(given as readonly PluginPolicy[])]
    : [given as PluginPolicy];
  if (o.effects || o.timeoutMs)
    layers.push({
      ...(o.timeoutMs ? { allServers: { timeoutMs: o.timeoutMs } } : {}),
      ...(o.effects
        ? {
            servers: Object.fromEntries(
              Object.entries(o.effects).map(([s, effects]) => [s, { effects }]),
            ),
          }
        : {}),
    });
  return pluginTerms(layers);
}

/** `ctx.status`, also where a setup is called without a kit (`{}`). */
const sayOf =
  (ctx: Partial<PluginContext>) =>
  (id: string, facts: PartFacts | null, actions?: PartActions): void => {
    try {
      ctx.status?.(id, facts, actions);
    } catch {
      // Telling does not change what happens.
    }
  };

/** How a server is started (for one mount point), or why it cannot be. */
type Place =
  | { spec: McpServerSpec; cwd?: string }
  | { problem: Omit<PartFacts, "kind" | "name"> };

/** A plugin's server, before it is started. */
interface ServerGiven {
  name: string;
  prefix: string;
  /** The plugin's directory. */
  root?: string;
  /** As it is started for a mount point; without one, as the plugin has it. */
  at(mount?: string): Promise<Place>;
}

/** A plugin's server, as the agent has it: started once, or as often as its mount points differ. */
interface ServerGroup {
  name: string;
  /** Before its tools' names, and its prompts'. */
  prefix: string;
  terms: ServerTerms;
  given: ServerGiven;
  /** Its tools the agent has. */
  mine: readonly Tool<TurnScope>[];
  /** Every name it ever had: a call may still come by one it no longer has. */
  ever: Set<string>;
}

/** One start of a server, and what the agent has of it. */
interface Served {
  name: string;
  group: ServerGroup;
  mcp: McpServer;
  terms: ServerTerms;
  /** What it is started with: where that is the same, it is the same. */
  key: string;
  /** The parts it is told as, and the mount points each is for (none: the plugin is not used by them). */
  ids: ReadonlyMap<string, readonly string[]>;
  /** No mount point has it any more. */
  gone?: true;
  /** How it stands, but for its tools. */
  part: Omit<PartFacts, "kind" | "name" | "tools">;
  /** Its tools the agent has. */
  mine: readonly Tool<TurnScope>[];
  /** Those it has not, for their names are taken. */
  left: readonly string[];
  /** Being connected to, because someone asked. */
  reconnecting?: Promise<void> | undefined;
  /** Approved before the agent was assembled. */
  approved?: boolean;
}

const keyOf = (p: { spec: McpServerSpec; cwd?: string }) =>
  JSON.stringify([
    launchHash(p),
    "url" in p.spec ? [p.spec.auth ?? null, p.spec.oauth ?? null] : null,
  ]);

/**
 * Take every server's tools at once, connecting where they are not known;
 * one that fails, or whose tools' names are taken, is told and left out. Each
 * server's tools are a set of their own, with the exposure its policy (or its
 * size) gives, and follow what the server says it has.
 *
 * Used by mount point, a server is started once for all that start it the
 * same way. Its tools are those of any of them, each to be called for the
 * mount points whose own server has it.
 */
async function served(
  servers: readonly ServerGiven[],
  terms: PluginTerms,
  o: McpPluginOptions,
  ctx: Partial<PluginContext>,
): Promise<PluginParts> {
  const say = sayOf(ctx);
  const { onStderr } = o;
  const cache = o.cache ?? ctx.kv?.("mcp");
  const now = ctx.now;
  const { mounts } = ctx;
  const groups: ServerGroup[] = [];
  const list: Served[] = [];
  const of = (g: ServerGroup) => list.filter((s) => s.group === g);
  const toolsOf = (s: Served) => (s.mcp.started() ? s.mcp.tools : []);
  /** What serves a mount point. */
  const serving = (g: ServerGroup, mount: string | undefined) =>
    of(g).find((s) =>
      [...s.ids.values()].some((at) => at.includes(mount ?? "")),
    );
  /** What references have for a server at a mount point: its id, for a name may be another's later. */
  const shelfAt = (g: ServerGroup, mount: string) => `${g.name}@${mount}`;
  const openNow = () => mounts?.points().filter((p) => p.open) ?? [];
  /** Those the agent can use now. */
  const inUse = (g: ServerGroup) => {
    if (!mounts) return of(g);
    const used = new Set(openNow().map((p) => serving(g, p.id)));
    return of(g).filter((s) => used.has(s));
  };
  let ready = false;
  let closed = false;

  const kind = resourceKind(ctx.plugin ?? "plugin");
  /** How many resources of a server the agent can read. */
  const resourcesOf = (s: Served) =>
    s.terms.resources ? s.mcp.resources.length + s.mcp.templates.length : 0;
  /** What cannot be used by mount point: a tool, or a prompt, with a field called as the parameter for them at any of its servers. */
  const clashes = (g: ServerGroup) => {
    const { param } = mounts ?? {};
    const all = param === undefined ? [] : of(g);
    return {
      tools: new Set(
        all.flatMap((s) =>
          toolsOf(s)
            .filter((t) => hasField(t, param as string))
            .map((t) => t.name),
        ),
      ),
      prompts: new Set(
        all.flatMap((s) =>
          s.mcp.prompts
            .filter((p) => p.arguments?.some((a) => a.name === param))
            .map((p) => p.name),
        ),
      ),
    };
  };
  /** The prompts of a server that people can ask for. */
  const promptsOf = (s: Served) => {
    const { prompts } = clashes(s.group);
    return s.mcp.prompts.filter(
      (p) => !prompts.has(p.name) && terms.hasSkill(`${s.name}-${p.name}`),
    );
  };

  const tellPart = (s: Served) => {
    if (s.gone) return;
    const clash = s.left.length > 0 && !s.part.reason;
    const out = clashes(s.group);
    const unusable = [
      ...toolsOf(s).filter((t) => out.tools.has(t.name)),
      ...s.mcp.prompts.filter((p) => out.prompts.has(p.name)),
    ].map((x) => x.name);
    const field = unusable.length > 0 && !s.part.reason;
    const loose = s.mine
      .map((t) => t.name)
      .filter((n) => s.mcp.unchecked.includes(n));
    const notes = [
      ...(field
        ? [
            `left out, for they have a field named ${mounts?.param}, as the parameter for mount points is: ${unusable.join(", ")}`,
          ]
        : []),
      ...(clash
        ? [`left out, for their names are taken: ${s.left.join(", ")}`]
        : []),
      ...(loose.length
        ? [
            `input not checked, as their schema cannot be used: ${loose.join(", ")}`,
          ]
        : []),
    ];
    for (const [id, at] of s.ids)
      say(
        id,
        {
          kind: "mcp",
          name: s.name,
          ...(mounts ? { mounts: at } : {}),
          ...s.part,
          ...(field
            ? { reason: "field_clash" as const }
            : clash
              ? { reason: "name_clash" as const }
              : {}),
          // Why it stands as it does is not hidden by a note on its schemas.
          ...(field || clash || (notes.length && !s.part.message)
            ? { message: notes.join("; ") }
            : {}),
          ...(s.mcp.started() ? { tools: s.mine.length } : {}),
          ...(resourcesOf(s) ? { resources: resourcesOf(s) } : {}),
          ...(promptsOf(s).length ? { prompts: promptsOf(s).length } : {}),
        },
        {
          reconnect: () => reconnect(s),
          ...(s.mcp.login ? { login: (o) => login(s, o) } : {}),
          ...(s.mcp.logout ? { logout: s.mcp.logout } : {}),
          ...(s.mcp.fetch ? { fetch: s.mcp.fetch } : {}),
          ...(s.mcp.trust ? { trust: s.mcp.trust } : {}),
        },
      );
  };

  /** Whose each name is. Who has one keeps it while it has the tool. */
  const owner = new Map<string, ServerGroup>();
  /** Names the agent has elsewhere, among its other tools. */
  const barred = new Set<string>();
  const arrange = () => {
    for (const [name, g] of owner)
      if (
        barred.has(name) ||
        !of(g).some((s) => s.mcp.tools.some((t) => t.name === name))
      )
        owner.delete(name);
    for (const g of groups) {
      const all = new Map<string, Tool<TurnScope>[]>();
      const out = clashes(g).tools;
      for (const name of out) if (owner.get(name) === g) owner.delete(name);
      for (const s of of(g)) {
        const mine: Tool<TurnScope>[] = [];
        const left: string[] = [];
        for (const t of toolsOf(s)) {
          if (out.has(t.name)) continue;
          const has = barred.has(t.name) ? null : (owner.get(t.name) ?? g);
          if (has !== g) {
            left.push(t.name);
            continue;
          }
          owner.set(t.name, g);
          g.ever.add(t.name);
          mine.push(t);
          all.set(t.name, [...(all.get(t.name) ?? []), t]);
        }
        s.mine = mine;
        s.left = left;
      }
      g.mine = [...all.values()].map((same) =>
        mounts ? routed(g, same) : (same[0] as Tool<TurnScope>),
      );
    }
  };
  /**
   * One tool for what may be several servers': judged as the one that does
   * most, and run by the server of the call's mount point.
   */
  const routed = (
    g: ServerGroup,
    same: readonly Tool<TurnScope>[],
  ): Tool<TurnScope> => {
    const [first] = same as [Tool<TurnScope>];
    const { external: _, idempotent: __, ...rest } = first;
    const external = same.some((t) => t.external);
    const effect = same.reduce<Effect>(
      (e, t) => (SEVERITY[t.effect] > SEVERITY[e] ? t.effect : e),
      first.effect,
    );
    return {
      ...rest,
      // Taken when any of them would: its own server's schema decides below.
      input: {
        ...first.input,
        check: (v, path) => {
          const all = same.map((t) => t.input.check(v, path));
          return all.find((x) => x.ok) ?? (all[0] as (typeof all)[number]);
        },
      },
      effect,
      ...(external ? { external: true } : {}),
      ...(same.every((t) => t.idempotent) ? { idempotent: true } : {}),
      run: (input, c) => {
        const own = serving(g, c.scope.mount)?.mine.find(
          (t) => t.name === first.name,
        );
        const notSent = (why: string) =>
          fail("unavailable", `${g.name}: ${why}`, {
            details: { delivery: "not_sent" },
          });
        if (!own) return notSent("it does not have this tool now");
        if (
          SEVERITY[own.effect] > SEVERITY[effect] ||
          (own.external && !external)
        )
          return notSent(
            "the tool does more than it said before; call it again to have it judged as it is now",
          );
        const checked = own.input.check(input);
        return checked.ok
          ? own.run(checked.value, c)
          : fail(
              "invalid_input",
              "the input does not match the tool's schema",
              {
                issues: checked.issues,
              },
            );
      },
    };
  };

  /** The names the agent took last: a new one it will not take is what is in the way. */
  let taken = new Set<string>();
  let taking: Promise<void> = Promise.resolve();
  const changed = () => {
    barred.clear();
    arrange();
    for (const s of list) tellPart(s);
    if (!ready || closed) return;
    taking = taking.then(async () => {
      try {
        await ctx.toolsChanged?.();
      } catch {
        for (const name of owner.keys()) if (!taken.has(name)) barred.add(name);
        arrange();
        for (const s of list) tellPart(s);
        await ctx.toolsChanged?.().catch(() => undefined);
      }
      taken = new Set(owner.keys());
    });
  };

  const heard = (s: Served, e: McpEvent) => {
    if (s.gone) return;
    const { kind, ...attrs } = e;
    ctx.telemetry?.point(`mcp.${kind}`, {
      ...attrs,
      ...("error" in e ? { error: maskTokens(e.error) } : {}),
    });
    if (kind === "stderr" || kind === "form_asked" || kind === "form_answered")
      return;
    if (kind === "resources_changed") return ready ? tellPart(s) : undefined;
    if (kind === "prompts_changed") {
      // Which of them can be used hangs on all its servers.
      if (ready) for (const x of of(s.group)) tellPart(x);
      return;
    }
    if (kind === "tools_changed") return changed();
    if (kind === "needs_approval" || kind === "revoked") {
      s.part = NEEDS_APPROVAL;
      // It has no tools now, whether it had any or not.
      return ready ? changed() : undefined;
    }
    if (kind === "approved") {
      if (ready) void restart(s).catch(() => undefined);
      else s.approved = true;
      return;
    }
    if (kind === "logged_in") {
      s.part = { state: s.mcp.connected() ? "ready" : "idle" };
      // Without a tool list there is no call to connect at.
      if (ready && !s.mcp.started())
        return void reconnect(s).catch(() => undefined);
    } else if (kind === "logged_out")
      s.part = { state: "needs_login", message: "logged out" };
    else if (kind === "needs_auth")
      s.part = { state: "needs_login", message: e.message };
    else if (kind === "reconnect_failed")
      s.part = connectFailed(e.error, e.retryAt);
    else if (kind === "closed") s.part = { state: "disconnected" };
    else if (kind === "idle") s.part = { state: "idle" };
    else s.part = { state: "ready" };
    if (ready) tellPart(s);
  };

  const reconnect = (s: Served, how?: "start"): Promise<void> => {
    s.reconnecting ??= connectTo(s, how).finally(() => {
      s.reconnecting = undefined;
    });
    return s.reconnecting;
  };

  /** Approved: started, or `idle` where its tools are known. One being tried on the old terms is let end first. */
  const restart = async (s: Served) => {
    await s.reconnecting?.catch(() => undefined);
    if (!closed) await reconnect(s, "start");
  };

  /** A person's login, begun. Once it is made, a server whose tools are not known is connected to for them. */
  async function login(s: Served, options: LoginOptions) {
    if (!s.mcp.login) throw new Error("it has no login");
    const begun = await s.mcp.login(options);
    return {
      ...begun,
      async complete(given: string) {
        await begun.complete(given);
        // How that went is the part's to say: the login is made.
        await s.reconnecting?.catch(() => undefined);
      },
    };
  }

  async function connectTo(s: Served, how?: "start") {
    if (closed) throw new Error("the agent is closed");
    const known = s.mcp.started();
    if (known && s.mcp.connected()) return;
    s.part = { state: "starting" };
    tellPart(s);
    try {
      await (how === "start" ? s.mcp.start() : s.mcp.reconnect());
    } catch (e) {
      // A server that has been started tells its failures itself.
      if (!s.mcp.started()) {
        s.part = failedPart(e);
        tellPart(s);
      }
      throw e;
    }
    if (s.part.state === "starting")
      s.part = { state: s.mcp.connected() ? "ready" : "idle" };
    if (!known) changed();
  }

  for (const given of servers) {
    const { name, prefix } = given;
    const t = terms.server(name);
    if (t.enabled)
      groups.push({
        name,
        prefix,
        terms: t,
        given,
        mine: [],
        ever: new Set(),
      });
    else
      say(`server:${name}`, {
        kind: "mcp",
        name,
        state: "off",
        reason: "policy",
      });
  }
  const make = (
    group: ServerGroup,
    { spec, cwd }: { spec: McpServerSpec; cwd?: string },
    ids: Served["ids"],
  ): Served => {
    const { name, prefix, terms: t } = group;
    const { root } = group.given;
    const s: Served = {
      name,
      group,
      terms: t,
      key: keyOf({ spec, ...(cwd ? { cwd } : {}) }),
      ids,
      part: { state: "starting" },
      mine: [],
      left: [],
      mcp: mcpServer(spec, {
        prefix,
        ...(t.resources
          ? {
              refOf: (uri: string, mount?: string) =>
                !mounts
                  ? resourceRef(kind, name, uri)
                  : mount === undefined
                    ? undefined
                    : resourceRef(kind, shelfAt(group, mount), uri),
            }
          : {}),
        ...(ctx.approve ? { approve: ctx.approve } : {}),
        ...(o.formWaitMs === undefined ? {} : { formWaitMs: o.formWaitMs }),
        has: t.hasTool,
        effectOf: t.effect,
        ...(t.auth ? {} : { auth: false }),
        ...(o.credentials ? { credentials: o.credentials } : {}),
        ...(o.login ? { login: o.login } : {}),
        ...(cwd ? { cwd } : {}),
        trust: o.trust,
        root,
        ...(t.timeoutMs ? { timeoutMs: t.timeoutMs } : {}),
        ...(onStderr
          ? { onStderr: (text: string) => onStderr(name, text) }
          : {}),
        ...(cache ? { cache } : {}),
        ...(o.pool ? { pool: o.pool } : {}),
        ...(o.failFastMs === undefined ? {} : { failFastMs: o.failFastMs }),
        ...(o.idleMs === undefined ? {} : { idleMs: o.idleMs }),
        ...(now ? { now: () => now().getTime() } : {}),
        onEvent: (e) => heard(s, e),
      }),
    };
    return s;
  };

  /** Calls on their way, by id, and what they are for: held for a person, say. */
  const waiting = new Map<
    string,
    { group: ServerGroup; mount: string | undefined }
  >();
  /** Those nobody needs any more, which may have calls in flight. */
  const leaving = new Set<Served>();
  /** The parts told of last that no server is behind. */
  let problems = new Set<string>();
  /**
   * Have a server for every mount point, as it is to be started for it now:
   * those started the same way share one, and one nobody needs is closed
   * after the calls in flight on it, which nothing here waits for. A
   * mount point is its new server's at once, whether that starts or not.
   */
  const follow = async (points: () => readonly { id: string }[]) => {
    type Need = {
      group: ServerGroup;
      place: Exclude<Place, { problem: unknown }>;
      ids: Map<string, string[]>;
    };
    const needs = new Map<string, Need>();
    const wrong = new Map<string, PartFacts>();
    const at = points();
    for (const group of groups) {
      const { name, given } = group;
      const own = await given.at();
      for (const { id: mount } of at) {
        let place: Place;
        try {
          place = await given.at(mount);
        } catch (e) {
          place = {
            problem: {
              state: "failed",
              reason: "spec_invalid",
              message: messageOf(e),
            },
          };
        }
        const same =
          place === own ||
          (!("problem" in place) &&
            !("problem" in own) &&
            keyOf(place) === keyOf(own));
        const id = same ? `server:${name}` : `server:${name}@${mount}`;
        if ("problem" in place) {
          const had = wrong.get(id)?.mounts ?? [];
          wrong.set(id, {
            kind: "mcp",
            name,
            mounts: [...had, mount],
            ...place.problem,
          });
          continue;
        }
        const key = `${name}\n${keyOf(place)}`;
        const need = needs.get(key) ?? { group, place, ids: new Map() };
        needs.set(key, need);
        need.ids.set(id, [...(need.ids.get(id) ?? []), mount]);
      }
    }
    if (closed) return;
    const old = [...list];
    const told = new Set([
      ...problems,
      ...old.flatMap((s) => [...s.ids.keys()]),
    ]);
    const fresh: Served[] = [];
    list.length = 0;
    for (const { group, place, ids } of needs.values()) {
      const key = keyOf(place);
      const had = old.find((s) => s.group === group && s.key === key);
      const s = had ?? make(group, place, ids);
      s.ids = ids;
      list.push(s);
      if (!had) fresh.push(s);
    }
    const over = old.filter((s) => !list.includes(s));
    // What waits, waits for the server its mount point has now.
    for (const [call, w] of waiting) {
      for (const s of old) s.mcp.release(call);
      serving(w.group, w.mount)?.mcp.hold(call);
    }
    for (const s of over) {
      s.gone = true;
      leaving.add(s);
      void s.mcp
        .retire()
        .catch(() => undefined)
        .finally(() => leaving.delete(s));
    }
    for (const s of list) for (const id of s.ids.keys()) told.delete(id);
    for (const [id, facts] of wrong) {
      told.delete(id);
      say(id, facts);
    }
    for (const id of told) say(id, null);
    problems = new Set(wrong.keys());
    if (ready) changed();
    else for (const s of list) tellPart(s);
    await Promise.allSettled([...fresh.map((s) => reconnect(s, "start"))]);
    if (ready) await taking;
  };
  let following: Promise<void> = Promise.resolve();
  if (mounts) {
    await follow(mounts.points);
    mounts.onChange(() => {
      // One that failed does not keep the next from being followed.
      following = following
        .catch(() => undefined)
        .then(() => (closed ? undefined : follow(mounts.points)));
      return following;
    });
  } else
    for (const g of groups) {
      const place = await g.given.at();
      if ("problem" in place) continue;
      const s = make(g, place, new Map([[`server:${g.name}`, []]]));
      list.push(s);
      tellPart(s);
    }
  const results = mounts
    ? []
    : await Promise.allSettled(list.map((s) => s.mcp.start()));
  const names = new Set<string>();
  for (const [i, r] of results.entries()) {
    const s = list[i] as Served;
    if (r.status === "rejected") {
      s.part = failedPart(r.reason);
      continue;
    }
    const clash = s.mcp.tools.find((t) => names.has(t.name));
    if (clash) {
      await s.mcp.close().catch(() => undefined);
      say(`server:${s.name}`, {
        kind: "mcp",
        name: s.name,
        state: "failed",
        reason: "name_clash",
        message: `another server has a tool named ${clash.name}`,
      });
      results[i] = { status: "rejected", reason: null };
      continue;
    }
    for (const t of s.mcp.tools) names.add(t.name);
    if (s.part.state === "starting")
      s.part = { state: s.mcp.connected() ? "ready" : "idle" };
  }
  // One whose names were taken is out for good; one that did not start may still.
  for (const [i, r] of [...results.entries()].reverse())
    if (r.status === "rejected" && r.reason === null) {
      groups.splice(groups.indexOf((list[i] as Served).group), 1);
      list.splice(i, 1);
    }
  arrange();
  taken = new Set(owner.keys());
  ready = true;
  for (const s of list) {
    tellPart(s);
    if (s.approved && !s.mcp.started()) void restart(s).catch(() => undefined);
  }

  // Settled here: whether there is a tool for references may hang on it. One that has not started may have some yet.
  const readable = mounts
    ? groups.some((g) => g.terms.resources)
    : list.some(
        (s) => s.terms.resources && (!s.mcp.started() || resourcesOf(s) > 0),
      );
  /** Each server whose resources can be read: one for each open mount point. `name` is what its references have, `label` what it is called. */
  const shelves = () =>
    groups.flatMap((g) =>
      !g.terms.resources
        ? []
        : mounts
          ? openNow().flatMap((p) => {
              const s = serving(g, p.id);
              return s
                ? [
                    {
                      name: shelfAt(g, p.id),
                      label: `${g.name} (${mounts.param}: ${mounts.name(p.id)})`,
                      s,
                    },
                  ]
                : [];
            })
          : of(g).map((s) => ({ name: g.name, label: g.name, s })),
    );
  /**
   * A server's prompts at the open mount points. One that takes the same
   * arguments at all of them is one, with the mount point as its first
   * argument where there are several. One that does not is one for each.
   */
  const promptsAt = (g: ServerGroup, m: PluginMounts): PromptServer[] => {
    const all = new Map<
      string,
      { id: string; s: Served; prompt: McpPrompt }[]
    >();
    for (const { id } of openNow()) {
      const s = serving(g, id);
      for (const prompt of s ? promptsOf(s) : [])
        all.set(prompt.name, [
          ...(all.get(prompt.name) ?? []),
          { id, s: s as Served, prompt },
        ]);
    }
    const refAt = (id: string, uri: string) =>
      resourceRef(kind, shelfAt(g, id), uri);
    return [...all.values()].flatMap((at): PromptServer[] => {
      const takes = at.map(({ prompt }) =>
        JSON.stringify(
          (prompt.arguments ?? []).map((a) => [a.name, a.required === true]),
        ),
      );
      const differ = new Set(takes).size > 1;
      if (at.length === 1 || differ)
        return at.map(({ id, s, prompt }) => ({
          prefix: g.prefix,
          prompts: [prompt],
          ...(differ
            ? { mount: { id, called: `${m.param}: ${m.name(id)}` } }
            : {}),
          get: s.mcp.prompt,
          ...(g.terms.resources
            ? { refOf: (uri: string) => refAt(id, uri) }
            : {}),
        }));
      const { param } = m;
      const names = at.map(({ id }) => m.name(id)).join(", ");
      const which = (given: Record<string, string>) =>
        at.find(({ id }) => m.name(id) === given[param]);
      const [{ prompt }] = at as [(typeof at)[number]];
      return [
        {
          prefix: g.prefix,
          prompts: [
            {
              ...prompt,
              arguments: [
                {
                  name: param,
                  description: `${m.about} One of ${names}.`,
                  required: true,
                },
                ...(prompt.arguments ?? []),
              ],
            },
          ],
          leads: true,
          get: async (name, given) => {
            const { [param]: _, ...rest } = given;
            const one = which(given);
            if (!one) throw new Error(`${param} is one of ${names}`);
            return one.s.mcp.prompt(name, rest);
          },
          ...(g.terms.resources
            ? {
                refOf: (uri: string, given: Record<string, string>) => {
                  const one = which(given);
                  return one && refAt(one.id, uri);
                },
              }
            : {}),
        },
      ];
    });
  };
  /** A resource, for the tool that resolves its reference; a failure as that tool's. */
  const readFor = async (s: Served, uri: string) => {
    try {
      return await s.mcp.read(uri);
    } catch (e) {
      if (!(e instanceof McpCallError)) throw e;
      const failed = failedCall(s.name, READ, e);
      if (failed.ok) return null;
      const { code, message, retry, details } = failed.error;
      throw new ToolFailure(code, message, { retry, details });
    }
  };

  const policies = groups.flatMap((g): ToolPolicy<TurnScope>[] => [
    // A server a call waits for is not closed as idle, while a person is asked, say. The call itself holds the one that runs it.
    {
      id: "mcp-in-flight",
      before: (call, tool, turn) => {
        if (!g.ever.has(tool.name)) return { allow: true };
        if (mounts) {
          waiting.set(call.id, { group: g, mount: turn.mount });
          serving(g, turn.mount)?.mcp.hold(call.id);
        } else for (const s of of(g)) s.mcp.hold(call.id);
        return { allow: true };
      },
      after: (call) => {
        waiting.delete(call.id);
        for (const s of of(g)) s.mcp.release(call.id);
      },
    },
    ...(g.terms.ask === "never"
      ? []
      : [
          holdWhen<TurnScope>({
            match: (tool) =>
              g.ever.has(tool.name) &&
              (g.terms.ask === "always" || tool.effect !== "read"),
            reason: kitDefaults.mcp.askReason,
          }),
        ]),
  ]);
  const exposureOf = (g: ServerGroup) =>
    g.terms.exposure ??
    (g.mine.length > kitDefaults.mcp.discoverAbove ? "discover" : "always");
  /** What its servers say of how to use them, each once. */
  const howTo = (g: ServerGroup) =>
    [
      ...new Set(
        inUse(g).flatMap((s) =>
          s.mcp.instructions
            ? [cut(s.mcp.instructions, kitDefaults.mcp.instructionsChars)]
            : [],
        ),
      ),
    ].join("\n\n") || undefined;
  /** They come with its domain, which a server without tools has none of. */
  const onOpening = (g: ServerGroup) =>
    exposureOf(g) === "discover" && inUse(g).some((s) => s.mine.length > 0);
  return {
    tools: groups.map((g) => ({
      tools: () => g.mine,
      scope: (turn: TurnScope) => turn,
      // One server is the plugin's domain; of several, each is one.
      ...(groups.length > 1 && ctx.plugin
        ? { domain: { name: `${ctx.plugin}/${g.name}` } }
        : {}),
      instructions: () => howTo(g),
      ...(mounts
        ? {
            mounts: {
              has: (tool: string, mount: string) =>
                serving(g, mount)?.mine.some((t) => t.name === tool) ?? false,
            },
          }
        : {}),
      get exposure() {
        return exposureOf(g);
      },
    })),
    ...(policies.length ? { toolPolicies: policies } : {}),
    ...(readable
      ? {
          resolvers: [
            resourceResolver({
              kind,
              servers: () =>
                shelves().map(({ name, label, s }) => ({
                  name,
                  label,
                  resources: s.mcp.resources,
                  templates: s.mcp.templates,
                  read: (uri: string) => readFor(s, uri),
                })),
            }),
          ],
        }
      : {}),
    ...(groups.length
      ? {
          skills: [
            promptSkills(() =>
              groups.flatMap((g) =>
                mounts
                  ? promptsAt(g, mounts)
                  : of(g).map((s) => ({
                      prefix: g.prefix,
                      prompts: promptsOf(s),
                      get: s.mcp.prompt,
                      ...(g.terms.resources
                        ? {
                            refOf: (uri: string) =>
                              resourceRef(kind, g.name, uri),
                          }
                        : {}),
                    })),
              ),
            ),
          ],
        }
      : {}),
    ...(groups.length
      ? {
          instructions: () => {
            const shelved = readable ? shelves() : [];
            return groups
              .flatMap((g) => [
                (onOpening(g) ? undefined : howTo(g)) ?? [],
                ...shelved
                  .filter(({ s }) => s.group === g && resourcesOf(s) > 0)
                  .map(
                    ({ name, label }) =>
                      `Resources of ${oneLine(label)}: the reference ${resourceRef(kind, name)} lists them, each with a reference of its own.`,
                  ),
              ])
              .join("\n\n");
          },
        }
      : {}),
    async close() {
      closed = true;
      await Promise.allSettled([...list, ...leaving].map((s) => s.mcp.close()));
    },
  };
}

const connectFailed = (e: unknown, retryAt?: number): Served["part"] => ({
  state: "failed",
  reason: "connect_failed",
  message: messageOf(e),
  ...(retryAt === undefined ? {} : { retryAt }),
});

/** A server that did not start: for want of an approval or a login, or it failed. */
const failedPart = (e: unknown): Served["part"] => {
  const how = e instanceof McpCallError ? e.how : {};
  if (how.untrusted) return NEEDS_APPROVAL;
  return how.login
    ? { state: "needs_login", message: messageOf(e) }
    : connectFailed(e);
};

const NEEDS_APPROVAL: Served["part"] = {
  state: "needs_approval",
  reason: "untrusted",
};

const cut = (text: string, max: number) =>
  text.length > max ? `${text.slice(0, max - 1)}…` : text;

// ---------------------------------------------------------------------------
// Plugin directories

/** The manifest's fields the kit reads. */
export interface PluginManifest {
  name: string;
  description?: string;
  version?: string;
  skills?: string | readonly string[];
  mcpServers?: string | Readonly<Record<string, unknown>>;
  instructions?: string;
}

export interface LoadPluginOptions extends McpConnectionOptions {
  /** Where `${VAR}` in server specs comes from; default the process's. */
  env?: Readonly<Record<string, string | undefined>>;
  /** `${PLUGIN_DATA}`: a directory of the plugin's own that outlives updates; absent, a spec that names it needs setup. */
  dataDir?: string;
  /** Effects by server name, then the server's tool name: a policy layer (`ServerPolicy.effects`). */
  effects?: Readonly<Record<string, Readonly<Record<string, Effect>>>>;
  /** A policy layer for every server (`ServerPolicy.timeoutMs`). */
  timeoutMs?: number;
  /** What the host allows, in layers: each field at the strictest value any sets. */
  policy?: PolicyOption;
  /**
   * Start a stdio server only once a person approved what it runs
   * (`Agent.trust`): the program, arguments, working directory, environment,
   * and the files of the plugin's directory that these name. Until then it
   * is `needs_approval`, with no tools. A host that loads directories it
   * does not control should give one. Without it, every server is started.
   */
  trust?: TrustStore;
  /** A stdio server's stderr, as it comes; without it, stderr is dropped. */
  onStderr?: (server: string, text: string) => void;
  /** A skill folder that was not loaded, and why. */
  onSkip?: (folder: string, reason: string) => void;
  /**
   * Of a plugin used by mount point (`Mounts`): values of one's own for the
   * `${VAR}` in server specs, over `env`; undefined: none. Mount points whose
   * server is started the same way have one connection between them. Read
   * when the mount points change, and at `Agent.mountsChanged`.
   */
  mountEnv?: (
    mount: string,
  ) => Readonly<Record<string, string | undefined>> | undefined;
}

/** A plugin loaded from a directory: what it gives, before it is set up. */
export interface LoadedPlugin extends AgentPlugin {
  readonly dir: string;
  readonly manifest: PluginManifest;
  /** The servers it will start (their `${…}` expanded); those that cannot be are among `parts`. */
  readonly servers: readonly McpServerSpec[];
  /** What is known of its parts before it is set up: servers that need setup or are malformed, what the kit does not run. */
  readonly parts: readonly KnownPart[];
}

/** A directory that is not a plugin the kit can load: why (`PartReason`). */
export class PluginLoadError extends Error {
  constructor(
    readonly dir: string,
    readonly reason: PartReason,
    message: string,
  ) {
    super(message);
  }
}

/** Lowercase letters, digits, hyphens and dots, starting and ending with a letter or digit (Agent Plugins). */
const PLUGIN_NAME = /^[a-z0-9](?:[a-z0-9.-]{0,62}[a-z0-9])?$/;
const MANIFESTS = [
  "plugin.json",
  ".claude-plugin/plugin.json",
  ".codex-plugin/plugin.json",
];
/** Where a plugin's servers are, when the manifest does not say. */
const MCP_FILES = ["mcp.json", ".mcp.json"];

/**
 * Parts of the common layouts the kit does not run, by manifest key and by
 * the files that hold them. They are listed (`unsupported`), not dropped.
 */
const UNSUPPORTED: readonly { kind: string; files: readonly string[] }[] = [
  { kind: "hooks", files: ["hooks.json", "hooks/hooks.json"] },
  { kind: "commands", files: ["commands"] },
  { kind: "agents", files: ["agents"] },
  { kind: "lspServers", files: [".lsp.json"] },
  { kind: "outputStyles", files: ["output-styles"] },
  { kind: "apps", files: [".app.json"] },
  { kind: "monitors", files: ["monitors"] },
  { kind: "themes", files: ["themes"] },
  { kind: "workflows", files: ["workflows"] },
  { kind: "channels", files: [] },
  { kind: "userConfig", files: [] },
  { kind: "bin", files: ["bin"] },
];

const exists = (p: string) =>
  stat(p).then(
    () => true,
    () => false,
  );

/** Thrown inside the loader for one part; caught at that part's boundary. */
class PartProblem extends Error {
  constructor(
    readonly reason: PartReason,
    message: string,
    readonly missing?: readonly string[],
  ) {
    super(message);
  }
}

const readJson = async (
  p: string,
  reason: PartReason = "manifest_unreadable",
) => {
  try {
    return JSON.parse(await readFile(p, "utf8")) as unknown;
  } catch (e) {
    throw new PartProblem(
      reason,
      `${p}: ${e instanceof Error ? e.message : "cannot be read"}`,
    );
  }
};

/**
 * `${PLUGIN_ROOT}` (and `${CLAUDE_PLUGIN_ROOT}`), `${PLUGIN_DATA}`,
 * `${VAR}`, `${VAR:-default}`. What has no value is added to `missing`.
 */
function expand(
  value: string,
  vars: {
    root: string;
    data?: string | undefined;
    env: Readonly<Record<string, string | undefined>>;
  },
  missing: Set<string>,
): string {
  return value.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g,
    (_, key: string, fallback: string | undefined) => {
      if (key === "PLUGIN_ROOT" || key === "CLAUDE_PLUGIN_ROOT")
        return vars.root;
      if (key === "PLUGIN_DATA" || key === "CLAUDE_PLUGIN_DATA") {
        if (vars.data !== undefined) return vars.data;
        missing.add(key);
        return "";
      }
      const v = vars.env[key];
      if (v !== undefined && v !== "") return v;
      if (fallback !== undefined) return fallback;
      missing.add(key);
      return "";
    },
  );
}

const strings = (v: unknown, where: string): string[] => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string"))
    throw new PartProblem("spec_invalid", `${where} must be a list of strings`);
  return v as string[];
};

const stringMap = (v: unknown, where: string): Record<string, string> => {
  if (v === undefined) return {};
  if (!isRecord(v) || Object.values(v).some((x) => typeof x !== "string"))
    throw new PartProblem("spec_invalid", `${where} must map names to strings`);
  return v as Record<string, string>;
};

/** A server's `oauth`: `{ clientId?, clientSecret?, scopes? }`, scopes as a list or a string. */
const clientOf = (
  v: unknown,
  where: string,
  x: (v: string) => string,
): OAuthClient => {
  if (!isRecord(v))
    throw new PartProblem("spec_invalid", `${where} must be an object`);
  const { clientId, clientSecret, scopes } = v;
  for (const s of [clientId, clientSecret])
    if (s !== undefined && typeof s !== "string")
      throw new PartProblem(
        "spec_invalid",
        `${where} clientId and clientSecret must be strings`,
      );
  const all =
    typeof scopes === "string"
      ? scopes.split(/\s+/).filter(Boolean)
      : strings(scopes, `${where} scopes`);
  return {
    ...(clientId ? { clientId: x(clientId as string) } : {}),
    ...(clientSecret ? { clientSecret: x(clientSecret as string) } : {}),
    ...(all.length ? { scopes: all.map(x) } : {}),
  };
};

/** One server of a servers file: its spec, or why it has none. */
type ServerOutcome =
  | { name: string; spec: McpServerSpec; cwd?: string }
  | { name: string; problem: PartProblem };

/** The transports the kit speaks: stdio, and streamable HTTP by any of its names. */
const STDIO = new Set([undefined, "stdio"]);
const HTTP = new Set([undefined, "http", "streamable-http", "streamableHttp"]);

async function serversOf(
  raw: unknown,
  root: string,
  o: LoadPluginOptions,
  where: string,
): Promise<ServerOutcome[]> {
  if (!isRecord(raw))
    throw new PartProblem("spec_invalid", `${where} must be an object`);
  const map = isRecord(raw.mcpServers) ? raw.mcpServers : raw;
  const vars = { root, data: o.dataDir, env: o.env ?? process.env };
  return Promise.all(
    Object.entries(map)
      .filter(([name]) => name !== "$schema")
      .map(async ([name, s]): Promise<ServerOutcome> => {
        const at = `${where}: ${name}`;
        try {
          if (!isRecord(s))
            throw new PartProblem("spec_invalid", `${at} must be an object`);
          const missing = new Set<string>();
          const x = (v: string) => expand(v, vars, missing);
          const xs = (m: Record<string, string>) =>
            Object.fromEntries(Object.entries(m).map(([k, v]) => [k, x(v)]));
          let out: ServerOutcome;
          if (typeof s.command === "string") {
            if (!STDIO.has(s.type as string | undefined))
              throw new PartProblem(
                "spec_invalid",
                `${at}: a command with transport ${String(s.type)}`,
              );
            const env = xs(stringMap(s.env, `${at} env`));
            const cwd =
              typeof s.cwd === "string"
                ? await cwdOf(root, x(s.cwd), vars.data)
                : undefined;
            out = {
              name,
              spec: {
                name,
                command: x(s.command),
                args: strings(s.args, `${at} args`).map(x),
                ...(Object.keys(env).length ? { env } : {}),
              },
              ...(cwd ? { cwd } : {}),
            };
          } else if (typeof s.url === "string") {
            if (!HTTP.has(s.type as string | undefined))
              throw new PartProblem(
                "transport_unsupported",
                `${at}: transport ${String(s.type)} is not supported`,
              );
            const headers = xs(stringMap(s.headers, `${at} headers`));
            if (s.auth !== undefined && s.auth !== false)
              throw new PartProblem(
                "spec_invalid",
                `${at} auth can only be false`,
              );
            const oauth =
              s.oauth === undefined
                ? null
                : clientOf(s.oauth, `${at} oauth`, x);
            out = {
              name,
              spec: {
                name,
                url: x(s.url),
                ...(Object.keys(headers).length ? { headers } : {}),
                ...(s.auth === false ? { auth: false } : {}),
                ...(oauth ? { oauth } : {}),
              },
            };
          } else
            throw new PartProblem(
              "spec_invalid",
              `${at} has neither a command nor a url`,
            );
          if (missing.size)
            throw new PartProblem(
              "missing_env",
              `${at} needs ${[...missing].map((k) => `\${${k}}`).join(", ")}`,
              [...missing],
            );
          return out;
        } catch (e) {
          if (e instanceof PartProblem) return { name, problem: e };
          throw e;
        }
      }),
  );
}

const within = (root: string, full: string) => {
  const r = relative(root, full);
  return r !== "" && !r.startsWith("..") && !isAbsolute(r);
};

/** A manifest's path, inside the plugin (links followed). */
const inside = async (root: string, p: string) => {
  const full = resolve(root, p);
  const real = await realpath(full).catch(() => full);
  const realRoot = await realpath(root).catch(() => root);
  if (isAbsolute(p) || !within(root, full) || !within(realRoot, real))
    throw new PartProblem("path_outside", `${p} is outside the plugin`);
  return full;
};

/** A stdio server's working directory: the plugin's, or its data directory, or in one of them. */
const cwdOf = async (root: string, p: string, data?: string) => {
  const full = resolve(root, p);
  const real = await realpath(full).catch(() => full);
  for (const base of data ? [root, data] : [root]) {
    const b = resolve(base);
    const realBase = await realpath(b).catch(() => b);
    if (
      (full === b || within(b, full)) &&
      (real === realBase || within(realBase, real))
    )
      return full;
  }
  throw new PartProblem("path_outside", `${p} is outside the plugin`);
};

/** A skill source keeping only the skills `has` allows (by their own names). */
function onlySkills(
  source: SkillSource,
  has: (name: string) => boolean,
): SkillSource {
  return {
    list: async () => (await source.list()).filter((s) => has(s.name)),
    read: async (name, args) => (has(name) ? source.read(name, args) : null),
  };
}

/**
 * A plugin's skills with the MCP tools their `allowed-tools` name by the
 * runtime's convention (`mcp__<server>__<tool>`) named as the kit names them.
 */
function toolsNamed(
  source: SkillSource,
  servers: readonly { names: readonly string[]; prefix: string }[],
): SkillSource {
  const own = (entry: string) => {
    for (const { names, prefix } of servers)
      for (const n of names) {
        if (entry === `mcp__${n}`) return `${prefix}-*`;
        if (entry.startsWith(`mcp__${n}__`))
          return `${prefix}-${entry.slice(`mcp__${n}__`.length)}`;
      }
    return entry;
  };
  const named = <T extends SkillMeta>(m: T): T =>
    m.allowedTools ? { ...m, allowedTools: m.allowedTools.map(own) } : m;
  return {
    list: async () => (await source.list()).map(named),
    read: async (name) => {
      const d = await source.read(name);
      return d && named(d);
    },
  };
}

const problemPart = (
  id: string,
  kind: string,
  p: PartProblem,
  name?: string,
): KnownPart => ({
  id,
  kind,
  ...(name ? { name } : {}),
  state: p.reason === "missing_env" ? "needs_setup" : "failed",
  reason: p.reason,
  message: maskTokens(p.message),
  ...(p.missing ? { missing: p.missing } : {}),
});

/**
 * Load a plugin from a directory in the common layout (Agent Plugins, and
 * the Claude and Codex ones). The manifest and server specs are read now;
 * skills and instructions are read when used, so an edit shows; servers
 * connect when an agent is assembled.
 *
 * Only a manifest that cannot be read, or a name that is not valid, fails
 * here (`PluginLoadError`). Any other part that is wrong is left out and
 * listed among `parts` (and, once installed, in `Agent.plugins()`): a server
 * whose spec is malformed or needs a value it does not have, a path that
 * leads outside, a skill folder that is not a skill, what the kit does not
 * run.
 */
export async function loadPlugin(
  dir: string,
  o: LoadPluginOptions = {},
): Promise<LoadedPlugin> {
  const root = resolve(dir);
  let manifestPath: string | undefined;
  for (const m of MANIFESTS)
    if (await exists(join(root, m))) {
      manifestPath = join(root, m);
      break;
    }
  if (!manifestPath)
    throw new PluginLoadError(
      root,
      "manifest_unreadable",
      `${root}: no plugin.json`,
    );
  let raw: unknown;
  try {
    raw = await readJson(manifestPath);
  } catch (e) {
    throw new PluginLoadError(root, "manifest_unreadable", messageOf(e));
  }
  if (!isRecord(raw))
    throw new PluginLoadError(
      root,
      "manifest_unreadable",
      `${manifestPath} must be an object`,
    );
  const name = raw.name;
  if (typeof name !== "string" || !PLUGIN_NAME.test(name))
    throw new PluginLoadError(
      root,
      "name_invalid",
      `${manifestPath}: name must be lowercase letters, digits, hyphens and dots`,
    );
  const manifest = raw as unknown as PluginManifest;
  const prefix = name.replace(/\./g, "-");
  const known: KnownPart[] = [];

  // Servers: each its own part; the file they are in, one more.
  let outcomes: ServerOutcome[] = [];
  /** The servers as they are written, and where. */
  let written: { raw: unknown; where: string } | null = null;
  const take = async (from: { raw: unknown; where: string }) => {
    outcomes = await serversOf(from.raw, root, o, from.where);
    written = from;
  };
  try {
    if (isRecord(raw.mcpServers))
      await take({ raw: raw.mcpServers, where: manifestPath });
    else if (typeof raw.mcpServers === "string") {
      const path = await inside(root, raw.mcpServers);
      await take({ raw: await readJson(path, "spec_invalid"), where: path });
    } else
      for (const f of MCP_FILES)
        if (await exists(join(root, f))) {
          const path = join(root, f);
          await take({
            raw: await readJson(path, "spec_invalid"),
            where: path,
          });
          break;
        }
  } catch (e) {
    if (!(e instanceof PartProblem)) throw e;
    known.push(problemPart("mcp", "mcp", e));
  }
  const ready: { spec: McpServerSpec; cwd?: string }[] = [];
  for (const s of outcomes)
    if ("problem" in s)
      known.push(problemPart(`server:${s.name}`, "mcp", s.problem, s.name));
    else ready.push(s);

  // Skills: a folder that cannot be found is a part; one that is not a skill is told at setup.
  const skillDirs: string[] = [];
  const skillPaths =
    raw.skills === undefined
      ? ["skills"]
      : typeof raw.skills === "string"
        ? [raw.skills]
        : Array.isArray(raw.skills)
          ? (raw.skills as unknown[])
          : [raw.skills];
  for (const p of skillPaths)
    try {
      if (typeof p !== "string")
        throw new PartProblem(
          "spec_invalid",
          `${manifestPath} skills must be paths`,
        );
      skillDirs.push(await inside(root, p));
    } catch (e) {
      if (!(e instanceof PartProblem)) throw e;
      known.push(problemPart(`skills:${String(p)}`, "skills", e));
    }

  let instructionsPath: string | null = null;
  try {
    const p =
      typeof raw.instructions === "string"
        ? await inside(root, raw.instructions)
        : join(root, "INSTRUCTIONS.md");
    if (typeof raw.instructions === "string" || (await exists(p)))
      instructionsPath = p;
  } catch (e) {
    if (!(e instanceof PartProblem)) throw e;
    known.push(problemPart("instructions", "instructions", e));
  }

  for (const u of UNSUPPORTED) {
    let found = raw[u.kind] !== undefined;
    for (const f of u.files)
      if (!found && (await exists(join(root, f)))) found = true;
    if (found)
      known.push({
        id: u.kind,
        kind: u.kind,
        state: "unsupported",
        reason: "unsupported",
      });
  }

  const terms = termsOf(name, o);
  const about = {
    ...(typeof raw.description === "string"
      ? { description: raw.description }
      : {}),
    ...(typeof raw.version === "string" ? { version: raw.version } : {}),
    dir: root,
  };

  return {
    name,
    runs: true,
    about,
    dir: root,
    manifest,
    servers: ready.map((s) => s.spec),
    parts: known,
    async setup(ctx) {
      const say = sayOf(ctx);
      // By mount point, a server that wants a value may have it at one.
      const byMount = ctx.mounts !== undefined && terms.enabled;
      const asked = new Set(outcomes.map((x) => `server:${x.name}`));
      for (const { id, ...facts } of known)
        if (!byMount || !asked.has(id)) say(id, facts);
      if (!terms.enabled) {
        for (const s of ready)
          say(`server:${s.spec.name}`, {
            kind: "mcp",
            name: s.spec.name,
            state: "off",
            reason: "policy",
          });
        if (instructionsPath)
          say("instructions", {
            kind: "instructions",
            state: "off",
            reason: "policy",
          });
        const all = combineSkills(
          skillDirs.map((d) => ({ source: dirSkills(d), prefix })),
        );
        for (const s of await all.list().catch(() => [])) {
          const own = s.name.slice(prefix.length + 1);
          say(`skill:${own}`, {
            kind: "skill",
            name: own,
            state: "off",
            reason: "policy",
          });
        }
        return {};
      }
      const skipped: { folder: string; reason: string }[] = [];
      const skills: SkillSource = combineSkills(
        skillDirs.map((d) => ({
          source: onlySkills(
            dirSkills(d, {
              onSkip: (folder, reason) => {
                skipped.push({ folder, reason });
                o.onSkip?.(folder, reason);
              },
            }),
            terms.hasSkill,
          ),
          prefix,
        })),
      );
      // What each folder holds now, for the parts; the agent reads them again when used.
      const all = combineSkills(
        skillDirs.map((d) => ({ source: dirSkills(d), prefix })),
      );
      const listed = await all.list().catch(() => []);
      const kept = new Set(
        (await skills.list().catch(() => [])).map((s) => s.name),
      );
      for (const s of listed) {
        const own = s.name.slice(prefix.length + 1);
        say(`skill:${own}`, {
          kind: "skill",
          name: own,
          ...(kept.has(s.name)
            ? { state: "ready" as const }
            : { state: "off" as const, reason: "policy" as const }),
        });
      }
      for (const s of skipped)
        say(`skill:${s.folder}`, {
          kind: "skill",
          name: s.folder,
          state: "failed",
          reason: "skill_invalid",
          message: s.reason,
        });

      const names = (byMount ? outcomes : ready.map((s) => s.spec)).map(
        (s) => s.name,
      );
      const toolPrefix = (server: string) =>
        names.length > 1
          ? `${prefix}-${server.replace(TOOL_NAME, "_")}`
          : prefix;
      const parts = await served(
        names.map((server) => {
          const placeOf = (all: readonly ServerOutcome[]): Place => {
            const x = all.find((one) => one.name === server);
            if (!x) throw new Error(`no server ${server}`);
            if ("problem" in x) {
              const {
                id: _,
                kind: __,
                name: ___,
                ...problem
              } = problemPart("", "mcp", x.problem);
              return { problem };
            }
            return { spec: x.spec, cwd: x.cwd ?? root };
          };
          const own = placeOf(outcomes);
          return {
            name: server,
            prefix: toolPrefix(server),
            root,
            at: async (mount?: string) => {
              const env = mount === undefined ? undefined : o.mountEnv?.(mount);
              if (!env || !written) return own;
              const all = { ...(o.env ?? process.env), ...env };
              return placeOf(
                await serversOf(
                  written.raw,
                  root,
                  { ...o, env: all },
                  written.where,
                ),
              );
            },
          };
        }),
        terms,
        o,
        ctx,
      );
      const own = instructionsPath;
      if (own) say("instructions", { kind: "instructions", state: "ready" });
      const fromServers = parts.instructions;
      return {
        ...parts,
        skills: [
          ...(parts.skills ?? []),
          toolsNamed(
            skills,
            names.map((server) => {
              const n = server.replace(TOOL_NAME, "_");
              return {
                names: [n, `plugin_${name.replace(TOOL_NAME, "_")}_${n}`],
                prefix: toolPrefix(server),
              };
            }),
          ),
        ],
        ...(own || fromServers
          ? {
              instructions: async () =>
                [
                  own ? (await readFile(own, "utf8")).trim() : "",
                  typeof fromServers === "function"
                    ? await fromServers()
                    : (fromServers ?? ""),
                ]
                  .filter(Boolean)
                  .join("\n\n"),
            }
          : {}),
      };
    },
  };
}

/** What a broken folder is installed as: a plugin that gives nothing and says why. */
function brokenPlugin(dir: string, e: PluginLoadError): AgentPlugin {
  const name =
    basename(dir)
      .toLowerCase()
      .replace(/[^a-z0-9-]+/g, "-")
      .replace(/^-+|-+$/g, "") || "plugin";
  return {
    name,
    runs: true,
    about: { dir },
    setup(ctx) {
      sayOf(ctx)("manifest", {
        kind: "manifest",
        state: "failed",
        reason: e.reason,
        message: maskTokens(e.message),
      });
      return {};
    },
  };
}

/**
 * Every plugin directory under `dir` (a folder with a manifest). A folder
 * whose manifest cannot be loaded is one too, named after the folder: it
 * gives nothing and lists its `manifest` part as `failed`.
 */
export async function loadPlugins(
  dir: string,
  o: LoadPluginOptions = {},
): Promise<(LoadedPlugin | AgentPlugin)[]> {
  const out: (LoadedPlugin | AgentPlugin)[] = [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!e.isDirectory() || e.name.startsWith(".")) continue;
    const d = join(dir, e.name);
    let found = false;
    for (const m of MANIFESTS) if (await exists(join(d, m))) found = true;
    if (!found) continue;
    try {
      out.push(await loadPlugin(d, o));
    } catch (err) {
      if (!(err instanceof PluginLoadError)) throw err;
      out.push(brokenPlugin(resolve(d), err));
    }
  }
  return out;
}
