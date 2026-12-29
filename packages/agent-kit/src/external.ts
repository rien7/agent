/**
 * External capabilities: MCP servers whose tools the kit serves itself, and
 * plugins loaded from a directory in the common layout.
 *
 * An external MCP server's tools become kit tools: the kit connects to the
 * server as a client and serves each tool to the runtime through its own
 * pipeline, so tool policies, approvals, receipts and the journal apply to
 * them as to any other. Their effect is read off the server's annotations
 * (`readOnlyHint` → read, `destructiveHint` → destructive, else write); the
 * host can say otherwise per tool. The server checks its own input.
 *
 * A plugin directory:
 *
 *     plugin.json                (or .claude-plugin/plugin.json, .codex-plugin/plugin.json)
 *     skills/<name>/SKILL.md     (and files beside it)
 *     .mcp.json                  ({ "mcpServers": { <server>: { command, args, env } | { url, headers } } })
 *     INSTRUCTIONS.md
 *
 * Its skills are named `<plugin>-<name>`, its tools `<plugin>-<tool>` (with
 * more than one server, `<plugin>-<server>-<tool>`). The manifest can point
 * elsewhere: `skills` (a path or paths), `mcpServers` (a path or the servers
 * themselves), `instructions` (a path). In server specs `${PLUGIN_ROOT}`
 * (and `${CLAUDE_PLUGIN_ROOT}`) is the plugin's directory; `${VAR}` and
 * `${VAR:-default}` come from `env`.
 *
 * Needs `@modelcontextprotocol/sdk` for the servers.
 */

import { readdir, readFile, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import {
  check,
  DESCRIPTION_MAX,
  type Effect,
  fail,
  maskTokens,
  type ObjectSchema,
  ok,
  type Tool,
  ToolFailure,
  type ToolPart,
} from "@rien7/agent-tools";
import { combineSkills, type SkillSource } from "./skills.ts";
import { dirSkills } from "./skills-fs.ts";
import type {
  AgentPlugin,
  McpServerSpec,
  PluginParts,
  PluginTelemetry,
  TurnScope,
} from "./types.ts";

export interface McpToolsOptions {
  /** Before each tool's name: `<prefix>-<tool>`. */
  prefix?: string;
  /** Effects by the server's tool name, over its annotations. */
  effects?: Readonly<Record<string, Effect>>;
  /** Only these of the server's tools (by its names). */
  only?: readonly string[];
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
      .filter((t) => !o.only || o.only.includes(t.name))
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
          effect: o.effects?.[t.name] ?? effectOf(a),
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
    return {
      server: spec.name,
      tools,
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
  /** Effects by server name, then the server's tool name. */
  effects?: Readonly<Record<string, Readonly<Record<string, Effect>>>>;
  timeoutMs?: number;
  /** A stdio server's stderr, as it comes; without it, stderr is dropped. */
  onStderr?: (server: string, text: string) => void;
}

/**
 * A plugin serving MCP servers' tools through the kit, each named
 * `<server>-<tool>`. Each agent it is installed on connects on its own.
 */
export function mcpPlugin(
  name: string,
  servers: readonly McpServerSpec[],
  o: McpPluginOptions = {},
): AgentPlugin {
  return {
    name,
    async setup(ctx) {
      return toolsOf(
        servers.map((s) => ({ spec: s, prefix: s.name })),
        o,
        ctx.telemetry,
      );
    },
  };
}

/** A connection's events as the plugin's telemetry points (`<plugin>.mcp.<kind>`). */
const mcpPoints =
  (t: PluginTelemetry) =>
  (e: McpEvent): void => {
    const { kind, ...attrs } = e;
    t.point(`mcp.${kind}`, {
      ...attrs,
      ...("error" in e ? { error: maskTokens(e.error) } : {}),
    });
  };

async function toolsOf(
  servers: readonly { spec: McpServerSpec; prefix: string; cwd?: string }[],
  o: McpPluginOptions,
  telemetry: PluginTelemetry,
): Promise<Pick<PluginParts, "tools" | "close">> {
  const effects = o.effects ?? {};
  const { timeoutMs, onStderr } = o;
  const onEvent = mcpPoints(telemetry);
  const open: McpTools[] = [];
  const closeAll = () => Promise.allSettled(open.map((c) => c.close()));
  try {
    for (const s of servers) {
      const fx = effects[s.spec.name];
      open.push(
        await connectMcp(s.spec, {
          prefix: s.prefix,
          ...(fx ? { effects: fx } : {}),
          ...(s.cwd ? { cwd: s.cwd } : {}),
          ...(timeoutMs ? { timeoutMs } : {}),
          ...(onStderr
            ? { onStderr: (text: string) => onStderr(s.spec.name, text) }
            : {}),
          onEvent,
        }),
      );
    }
  } catch (e) {
    await closeAll();
    throw e;
  }
  const tools = open.flatMap((c) => c.tools);
  const seen = new Set<string>();
  for (const t of tools) {
    if (seen.has(t.name)) {
      await closeAll();
      throw new Error(`two tools are named ${t.name}`);
    }
    seen.add(t.name);
  }
  return {
    tools,
    async close() {
      await closeAll();
    },
  };
}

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
  /** Effects by server name, then the server's tool name. */
  effects?: Readonly<Record<string, Readonly<Record<string, Effect>>>>;
  timeoutMs?: number;
  /** A stdio server's stderr, as it comes; without it, stderr is dropped. */
  onStderr?: (server: string, text: string) => void;
  /** A skill folder that was not loaded, and why. */
  onSkip?: (folder: string, reason: string) => void;
}

/** A plugin loaded from a directory: what it gives, before it is set up. */
export interface LoadedPlugin extends AgentPlugin {
  readonly dir: string;
  readonly manifest: PluginManifest;
  readonly servers: readonly McpServerSpec[];
}

const PLUGIN_NAME = /^[a-z0-9][a-z0-9-]{0,47}$/;
const MANIFESTS = [
  "plugin.json",
  ".claude-plugin/plugin.json",
  ".codex-plugin/plugin.json",
];

const exists = (p: string) =>
  stat(p).then(
    () => true,
    () => false,
  );

const readJson = async (p: string) => {
  try {
    return JSON.parse(await readFile(p, "utf8")) as unknown;
  } catch (e) {
    throw new Error(
      `${p}: ${e instanceof Error ? e.message : "cannot be read"}`,
    );
  }
};

const isRecord = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === "object" && !Array.isArray(v);

/** `${PLUGIN_ROOT}`, `${CLAUDE_PLUGIN_ROOT}`, `${VAR}`, `${VAR:-default}`. */
function expand(
  value: string,
  root: string,
  env: Readonly<Record<string, string | undefined>>,
  where: string,
): string {
  return value.replace(
    /\$\{([A-Za-z_][A-Za-z0-9_]*)(?::-([^}]*))?\}/g,
    (_, key: string, fallback: string | undefined) => {
      if (key === "PLUGIN_ROOT" || key === "CLAUDE_PLUGIN_ROOT") return root;
      const v = env[key];
      if (v !== undefined && v !== "") return v;
      if (fallback !== undefined) return fallback;
      throw new Error(`${where} needs \${${key}}`);
    },
  );
}

const strings = (v: unknown, where: string): string[] => {
  if (v === undefined) return [];
  if (!Array.isArray(v) || v.some((x) => typeof x !== "string"))
    throw new Error(`${where} must be a list of strings`);
  return v as string[];
};

const stringMap = (v: unknown, where: string): Record<string, string> => {
  if (v === undefined) return {};
  if (!isRecord(v) || Object.values(v).some((x) => typeof x !== "string"))
    throw new Error(`${where} must map names to strings`);
  return v as Record<string, string>;
};

function serversOf(
  raw: unknown,
  root: string,
  env: Readonly<Record<string, string | undefined>>,
  where: string,
): McpServerSpec[] {
  if (!isRecord(raw)) throw new Error(`${where} must be an object`);
  const map = isRecord(raw.mcpServers) ? raw.mcpServers : raw;
  return Object.entries(map).map(([name, s]): McpServerSpec => {
    const at = `${where}: ${name}`;
    if (!isRecord(s)) throw new Error(`${at} must be an object`);
    const x = (v: string) => expand(v, root, env, at);
    const xs = (m: Record<string, string>) =>
      Object.fromEntries(Object.entries(m).map(([k, v]) => [k, x(v)]));
    if (typeof s.command === "string") {
      const env_ = xs(stringMap(s.env, `${at} env`));
      return {
        name,
        command: x(s.command),
        args: strings(s.args, `${at} args`).map(x),
        ...(Object.keys(env_).length ? { env: env_ } : {}),
      };
    }
    if (typeof s.url === "string") {
      if (s.type !== undefined && s.type !== "http")
        throw new Error(`${at}: transport ${String(s.type)} is not supported`);
      const headers = xs(stringMap(s.headers, `${at} headers`));
      return {
        name,
        url: x(s.url),
        ...(Object.keys(headers).length ? { headers } : {}),
      };
    }
    throw new Error(`${at} has neither a command nor a url`);
  });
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
    throw new Error(`${p} is outside the plugin`);
  return full;
};

/**
 * Load a plugin from a directory in the common layout. The manifest and
 * server specs are read now (so a broken plugin fails here); skills and
 * instructions are read when used, so an edit shows; servers connect when
 * an agent is assembled.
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
  if (!manifestPath) throw new Error(`${root}: no plugin.json`);
  const raw = await readJson(manifestPath);
  if (!isRecord(raw)) throw new Error(`${manifestPath} must be an object`);
  const name = raw.name;
  if (typeof name !== "string" || !PLUGIN_NAME.test(name))
    throw new Error(
      `${manifestPath}: name must be lowercase letters, digits and hyphens`,
    );
  const manifest = raw as unknown as PluginManifest;
  const env = o.env ?? process.env;

  let servers: McpServerSpec[] = [];
  if (isRecord(raw.mcpServers))
    servers = serversOf(raw.mcpServers, root, env, manifestPath);
  else {
    const path =
      typeof raw.mcpServers === "string"
        ? await inside(root, raw.mcpServers)
        : join(root, ".mcp.json");
    if (typeof raw.mcpServers === "string" || (await exists(path)))
      servers = serversOf(await readJson(path), root, env, path);
  }

  const skillDirs =
    raw.skills === undefined
      ? [join(root, "skills")]
      : await Promise.all(
          (typeof raw.skills === "string"
            ? [raw.skills]
            : strings(raw.skills, `${manifestPath} skills`)
          ).map((p) => inside(root, p)),
        );
  const onSkip = o.onSkip;
  const skills: SkillSource = combineSkills(
    skillDirs.map((d) => ({
      source: dirSkills(d, onSkip ? { onSkip } : {}),
      prefix: name,
    })),
  );

  const instructionsPath =
    typeof raw.instructions === "string"
      ? await inside(root, raw.instructions)
      : join(root, "INSTRUCTIONS.md");
  const hasInstructions =
    typeof raw.instructions === "string" || (await exists(instructionsPath));

  return {
    name,
    dir: root,
    manifest,
    servers,
    async setup(ctx) {
      const served = await toolsOf(
        servers.map((s) => ({
          spec: s,
          prefix:
            servers.length > 1
              ? `${name}-${s.name.replace(TOOL_NAME, "_")}`
              : name,
          cwd: root,
        })),
        o,
        ctx.telemetry,
      );
      return {
        ...served,
        skills: [skills],
        ...(hasInstructions
          ? {
              instructions: async () =>
                (await readFile(instructionsPath, "utf8")).trim(),
            }
          : {}),
      };
    },
  };
}

/** Every plugin directory under `dir` (a folder with a manifest). */
export async function loadPlugins(
  dir: string,
  o: LoadPluginOptions = {},
): Promise<LoadedPlugin[]> {
  const out: LoadedPlugin[] = [];
  const entries = await readdir(dir, { withFileTypes: true }).catch(() => []);
  for (const e of entries.sort((a, b) => a.name.localeCompare(b.name))) {
    if (!e.isDirectory() || e.name.startsWith(".")) continue;
    const d = join(dir, e.name);
    let found = false;
    for (const m of MANIFESTS) if (await exists(join(d, m))) found = true;
    if (found) out.push(await loadPlugin(d, o));
  }
  return out;
}
