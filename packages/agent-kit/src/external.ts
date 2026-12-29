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
 * A plugin directory (Agent Plugins; Claude's and Codex's are read too):
 *
 *     plugin.json                (or .claude-plugin/plugin.json, .codex-plugin/plugin.json)
 *     skills/<name>/SKILL.md     (and files beside it)
 *     mcp.json                   (or .mcp.json: { "mcpServers": { <server>: { command, args, env } | { url, headers } } })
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
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  check,
  DESCRIPTION_MAX,
  type Effect,
  fail,
  holdWhen,
  maskTokens,
  type ObjectSchema,
  ok,
  type Tool,
  ToolFailure,
  type ToolPart,
  type ToolPolicy,
} from "@rien7/agent-tools";
import { kitDefaults } from "./defaults.ts";
import {
  type PluginPolicy,
  type PluginTerms,
  pluginTerms,
} from "./plugin-policy.ts";
import type { PartFacts, PartReason } from "./plugin-status.ts";
import { combineSkills, type SkillSource } from "./skills.ts";
import { dirSkills } from "./skills-fs.ts";
import type {
  AgentPlugin,
  McpServerSpec,
  PluginContext,
  PluginParts,
  PluginTelemetry,
  ToolEntry,
  TurnScope,
} from "./types.ts";

export interface McpToolsOptions {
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
  timeoutMs?: number;
  /** A stdio server's stderr, as it comes; without it, stderr is dropped. */
  onStderr?: (text: string) => void;
  /** What happened to the connection, as facts. */
  onEvent?: (event: McpEvent) => void;
}

/** What happened to a server's connection (`McpToolsOptions.onEvent`). */
export type McpEvent =
  | { kind: "connected"; server: string; tools: string[]; ms: number }
  /** The connection went away while open; the next call connects again. */
  | { kind: "closed"; server: string }
  | { kind: "reconnected"; server: string; ms: number }
  | { kind: "reconnect_failed"; server: string; error: string }
  /** A stdio server wrote to stderr: how much. */
  | { kind: "stderr"; server: string; chars: number };

/** A connected server: its tools as kit tools. */
export interface McpTools {
  readonly server: string;
  readonly tools: readonly Tool<TurnScope>[];
  /** What the server says about how to use it (`initialize`), if anything. */
  readonly instructions?: string;
  close(): Promise<void>;
}

const TOOL_NAME = /[^A-Za-z0-9_-]/g;

/** An object input the server checks itself: the kit checks it is an object. */
const serverChecked = (
  schema: Record<string, unknown>,
): ObjectSchema<Record<string, unknown>> => {
  const { $schema: _, ...json } = schema;
  const self: ObjectSchema<Record<string, unknown>> = {
    isOptional: false,
    isSecret: false,
    shape: {},
    json: () => ({ ...json, type: "object" }),
    check: (v, path = "") =>
      v !== null && typeof v === "object" && !Array.isArray(v)
        ? { ok: true, value: v as Record<string, unknown> }
        : { ok: false, issues: [{ path, message: "expected an object" }] },
    secrets: () => [],
    describe: () => self,
    optional: () => {
      throw new Error("an MCP tool's input is required");
    },
    nullable: () => {
      throw new Error("an MCP tool's input is not nullable");
    },
    secret: () => self,
  };
  return self;
};

const effectOf = (a: McpAnnotations | undefined): Effect =>
  a?.readOnlyHint ? "read" : a?.destructiveHint ? "destructive" : "write";

interface McpAnnotations {
  readOnlyHint?: boolean;
  destructiveHint?: boolean;
  idempotentHint?: boolean;
  openWorldHint?: boolean;
}

type McpContent =
  | { type: "text"; text: string }
  | { type: "image"; data: string; mimeType: string }
  | { type: string; [k: string]: unknown };

/** A content block that is neither text nor an image, as text: a resource's own text, else one line saying what is there. Bytes are counted, not shown: base64 tells a model nothing. */
const blockText = (c: McpContent): string => {
  const x = c as Record<string, unknown>;
  const line = (...parts: unknown[]) =>
    parts
      .filter((p) => typeof p === "string" && p.trim() !== "")
      .join(" ")
      .replace(/\s+/g, " ");
  const bytes = (what: string, type: unknown, data: unknown) =>
    `[${line(what, type)}, ${String(data ?? "").length} base64 chars]`;
  if (c.type === "audio") return bytes("audio", x.mimeType, x.data);
  if (c.type === "resource_link")
    return `[${line("resource", x.title ?? x.name, x.mimeType)}] ${line(x.uri)}`;
  if (c.type === "resource") {
    const r = (x.resource ?? {}) as Record<string, unknown>;
    if (typeof r.text === "string") return r.text;
    if (r.blob !== undefined)
      return line(bytes("binary", r.mimeType, r.blob), r.uri);
  }
  return JSON.stringify(c);
};

const resultOf = (r: Record<string, unknown>) => {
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
    else texts.push(blockText(c));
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

function transportOf(spec: McpServerSpec, o: McpToolsOptions) {
  if (!("command" in spec))
    return new StreamableHTTPClientTransport(new URL(spec.url), {
      requestInit: { headers: { ...(spec.headers ?? {}) } },
    });
  const t = new StdioClientTransport({
    command: spec.command,
    args: [...(spec.args ?? [])],
    ...(spec.env ? { env: { ...spec.env } } : {}),
    ...(o.cwd ? { cwd: o.cwd } : {}),
    stderr: o.onStderr || o.onEvent ? "pipe" : "ignore",
  });
  if (o.onStderr || o.onEvent)
    t.stderr?.on("data", (chunk: Buffer) => {
      const text = chunk.toString();
      o.onStderr?.(text);
      tellOf(o)({ kind: "stderr", server: spec.name, chars: text.length });
    });
  return t;
}

/**
 * Connect to an MCP server and take its tools as kit tools. The tools are
 * read once, at connection. A server that goes away is connected to again
 * at the next call; the call that failed is not repeated (it may have run).
 */
export async function connectMcp(
  spec: McpServerSpec,
  o: McpToolsOptions = {},
): Promise<McpTools> {
  let closing = false;
  let reconnecting: Promise<Client> | null = null;
  const tell = tellOf(o);
  const connect = async () => {
    const c = new Client({ name: "agent-kit", version: "0" });
    await c.connect(transportOf(spec, o));
    c.onclose = () => {
      if (current === c) {
        current = null;
        if (!closing) tell({ kind: "closed", server: spec.name });
      }
    };
    return c;
  };
  const began = Date.now();
  let current: Client | null = null;
  const client = await connect();
  current = client;
  /** The live connection, or a new one. */
  const live = async (): Promise<Client> => {
    if (closing) throw new Error("the connection is closed");
    if (current) return current;
    const at = Date.now();
    reconnecting ??= connect().then(
      (c) => {
        reconnecting = null;
        if (closing) {
          void c.close();
          throw new Error("the connection is closed");
        }
        current = c;
        tell({ kind: "reconnected", server: spec.name, ms: Date.now() - at });
        return c;
      },
      (e: unknown) => {
        reconnecting = null;
        tell({
          kind: "reconnect_failed",
          server: spec.name,
          error: e instanceof Error ? e.message : String(e),
        });
        throw e;
      },
    );
    return reconnecting;
  };
  try {
    const listed: {
      name: string;
      title?: string;
      description?: string;
      inputSchema: Record<string, unknown>;
      annotations?: McpAnnotations & { title?: string };
    }[] = [];
    let cursor: string | undefined;
    do {
      const page = await client.listTools(cursor ? { cursor } : {});
      listed.push(...(page.tools as typeof listed));
      cursor = page.nextCursor;
    } while (cursor);
    const names = new Set<string>();
    const tools = listed
      .filter(
        (t) =>
          (!o.only || o.only.includes(t.name)) && (o.has?.(t.name) ?? true),
      )
      .map((t): Tool<TurnScope> => {
        const own = t.name.replace(TOOL_NAME, "_");
        const name = o.prefix ? `${o.prefix}-${own}` : own;
        if (names.has(name))
          throw new Error(`${spec.name}: two tools are named ${name}`);
        names.add(name);
        const title = t.title ?? t.annotations?.title;
        const said = (t.description ?? "").trim() || title || t.name;
        const a = t.annotations;
        return check<TurnScope>({
          name,
          ...(title ? { title } : {}),
          description:
            said.length > DESCRIPTION_MAX
              ? `${said.slice(0, DESCRIPTION_MAX - 1)}…`
              : said,
          input: serverChecked(t.inputSchema ?? { type: "object" }),
          effect: o.effectOf?.(t.name) ?? o.effects?.[t.name] ?? effectOf(a),
          ...(a?.idempotentHint ? { idempotent: true } : {}),
          ...(a?.openWorldHint === false ? {} : { external: true }),
          ...(o.timeoutMs ? { timeoutMs: o.timeoutMs } : {}),
          async run(input, ctx) {
            try {
              const r = await (await live()).callTool(
                { name: t.name, arguments: input },
                undefined,
                {
                  signal: ctx.signal,
                  ...(o.timeoutMs ? { timeout: o.timeoutMs } : {}),
                },
              );
              return resultOf(r);
            } catch (e) {
              if (ctx.signal.aborted) throw e;
              throw new ToolFailure(
                "unavailable",
                `${spec.name}: ${e instanceof Error ? e.message : String(e)}`,
              );
            }
          },
        });
      });
    tell({
      kind: "connected",
      server: spec.name,
      tools: tools.map((t) => t.name),
      ms: Date.now() - began,
    });
    const instructions = client.getInstructions()?.trim();
    return {
      server: spec.name,
      tools,
      ...(instructions ? { instructions } : {}),
      async close() {
        closing = true;
        const c = current;
        current = null;
        await c?.close();
      },
    };
  } catch (e) {
    await client.close();
    throw e;
  }
}

export interface McpPluginOptions {
  /** Effects by server name, then the server's tool name: a policy layer (`ServerPolicy.effects`). */
  effects?: Readonly<Record<string, Readonly<Record<string, Effect>>>>;
  /** A policy layer for every server (`ServerPolicy.timeoutMs`). */
  timeoutMs?: number;
  /** What the host allows, in layers: each field at the strictest value any sets. */
  policy?: PolicyOption;
  /** A stdio server's stderr, as it comes; without it, stderr is dropped. */
  onStderr?: (server: string, text: string) => void;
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
 * `<server>-<tool>`. Each agent it is installed on connects on its own. A
 * server that cannot connect is listed as `failed` (`Agent.plugins`); the
 * others serve their tools.
 */
export function mcpPlugin(
  name: string,
  servers: readonly McpServerSpec[],
  o: McpPluginOptions = {},
): AgentPlugin {
  const terms = termsOf(name, o);
  return {
    name,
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
        servers.map((s) => ({ spec: s, prefix: s.name })),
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
  (id: string, facts: PartFacts | null): void => {
    try {
      ctx.status?.(id, facts);
    } catch {
      // Telling does not change what happens.
    }
  };

const messageOf = (e: unknown) =>
  maskTokens(e instanceof Error ? e.message : String(e));

/** A connection's events as the plugin's telemetry points (`<plugin>.mcp.<kind>`) and its part's status. */
const mcpPoints =
  (
    t: PluginTelemetry | undefined,
    say: (id: string, facts: PartFacts | null) => void,
    count: (server: string) => number,
  ) =>
  (e: McpEvent): void => {
    const { kind, ...attrs } = e;
    t?.point(`mcp.${kind}`, {
      ...attrs,
      ...("error" in e ? { error: maskTokens(e.error) } : {}),
    });
    const part = { kind: "mcp", name: e.server, tools: count(e.server) };
    if (kind === "closed")
      say(`server:${e.server}`, { ...part, state: "disconnected" });
    else if (kind === "reconnected")
      say(`server:${e.server}`, { ...part, state: "ready" });
    else if (kind === "reconnect_failed")
      say(`server:${e.server}`, {
        ...part,
        state: "disconnected",
        reason: "connect_failed",
        message: maskTokens(e.error),
      });
  };

/**
 * Connect to every server at once; one that fails, or whose tools' names
 * are taken, is told and left out. Each server's tools are a set of their
 * own, with the exposure its policy (or its size) gives.
 */
async function served(
  servers: readonly { spec: McpServerSpec; prefix: string; cwd?: string }[],
  terms: PluginTerms,
  o: McpPluginOptions,
  ctx: Partial<PluginContext>,
): Promise<PluginParts> {
  const say = sayOf(ctx);
  const { onStderr } = o;
  const counts = new Map<string, number>();
  const onEvent = mcpPoints(ctx.telemetry, say, (s) => counts.get(s) ?? 0);
  const live = servers.filter((s) => {
    if (terms.server(s.spec.name).enabled) return true;
    say(`server:${s.spec.name}`, {
      kind: "mcp",
      name: s.spec.name,
      state: "off",
      reason: "policy",
    });
    return false;
  });
  const results = await Promise.allSettled(
    live.map((s) => {
      const t = terms.server(s.spec.name);
      say(`server:${s.spec.name}`, {
        kind: "mcp",
        name: s.spec.name,
        state: "starting",
      });
      return connectMcp(s.spec, {
        prefix: s.prefix,
        has: t.hasTool,
        effectOf: t.effect,
        ...(s.cwd ? { cwd: s.cwd } : {}),
        ...(t.timeoutMs ? { timeoutMs: t.timeoutMs } : {}),
        ...(onStderr
          ? { onStderr: (text: string) => onStderr(s.spec.name, text) }
          : {}),
        onEvent,
      });
    }),
  );
  const open: McpTools[] = [];
  const taken = new Set<string>();
  const sets: ToolEntry[] = [];
  const policies: ToolPolicy<TurnScope>[] = [];
  const texts: string[] = [];
  for (const [i, r] of results.entries()) {
    const s = live[i] as (typeof live)[number];
    const id = `server:${s.spec.name}`;
    if (r.status === "rejected") {
      say(id, {
        kind: "mcp",
        name: s.spec.name,
        state: "failed",
        reason: "connect_failed",
        message: messageOf(r.reason),
      });
      continue;
    }
    const mcp = r.value;
    const clash = mcp.tools.find((t) => taken.has(t.name));
    if (clash) {
      await mcp.close().catch(() => undefined);
      say(id, {
        kind: "mcp",
        name: s.spec.name,
        state: "failed",
        reason: "name_clash",
        message: `another server has a tool named ${clash.name}`,
      });
      continue;
    }
    for (const t of mcp.tools) taken.add(t.name);
    open.push(mcp);
    counts.set(s.spec.name, mcp.tools.length);
    const t = terms.server(s.spec.name);
    const exposure =
      t.exposure ??
      (mcp.tools.length > kitDefaults.mcp.discoverAbove
        ? "discover"
        : "always");
    sets.push({ tools: mcp.tools, scope: (turn) => turn, exposure });
    if (t.ask !== "never") {
      const names = new Set(mcp.tools.map((x) => x.name));
      const always = t.ask === "always";
      policies.push(
        holdWhen<TurnScope>({
          match: (tool) =>
            names.has(tool.name) && (always || tool.effect !== "read"),
          reason: kitDefaults.mcp.askReason,
        }),
      );
    }
    if (mcp.instructions)
      texts.push(cut(mcp.instructions, kitDefaults.mcp.instructionsChars));
    say(id, {
      kind: "mcp",
      name: s.spec.name,
      state: "ready",
      tools: mcp.tools.length,
    });
  }
  return {
    tools: sets,
    ...(policies.length ? { toolPolicies: policies } : {}),
    ...(texts.length ? { instructions: texts.join("\n\n") } : {}),
    async close() {
      await Promise.allSettled(open.map((c) => c.close()));
    },
  };
}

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

export interface LoadPluginOptions {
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
  /** A stdio server's stderr, as it comes; without it, stderr is dropped. */
  onStderr?: (server: string, text: string) => void;
  /** A skill folder that was not loaded, and why. */
  onSkip?: (folder: string, reason: string) => void;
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

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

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
            out = {
              name,
              spec: {
                name,
                url: x(s.url),
                ...(Object.keys(headers).length ? { headers } : {}),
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
    read: async (name) => (has(name) ? source.read(name) : null),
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
  try {
    if (isRecord(raw.mcpServers))
      outcomes = await serversOf(raw.mcpServers, root, o, manifestPath);
    else if (typeof raw.mcpServers === "string") {
      const path = await inside(root, raw.mcpServers);
      outcomes = await serversOf(
        await readJson(path, "spec_invalid"),
        root,
        o,
        path,
      );
    } else
      for (const f of MCP_FILES)
        if (await exists(join(root, f))) {
          const path = join(root, f);
          outcomes = await serversOf(
            await readJson(path, "spec_invalid"),
            root,
            o,
            path,
          );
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
    about,
    dir: root,
    manifest,
    servers: ready.map((s) => s.spec),
    parts: known,
    async setup(ctx) {
      const say = sayOf(ctx);
      for (const { id, ...facts } of known) say(id, facts);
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

      const parts = await served(
        ready.map((s) => ({
          spec: s.spec,
          prefix:
            ready.length > 1
              ? `${prefix}-${s.spec.name.replace(TOOL_NAME, "_")}`
              : prefix,
          cwd: s.cwd ?? root,
        })),
        terms,
        o,
        ctx,
      );
      const own = instructionsPath;
      if (own) say("instructions", { kind: "instructions", state: "ready" });
      const fromServers = parts.instructions;
      return {
        ...parts,
        skills: [skills],
        ...(own || fromServers
          ? {
              instructions: async () =>
                [
                  own ? (await readFile(own, "utf8")).trim() : "",
                  typeof fromServers === "string" ? fromServers : "",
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
