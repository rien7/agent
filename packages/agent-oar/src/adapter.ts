/**
 * The kit on oar: one `oarHost` per adapter, sessions per conversation,
 * tools served over MCP (`serve`, e.g. `serveMcpTools`) into each
 * conversation's session options. It only carries calls: the kit has bound
 * them (scope, policies, approval, events).
 *
 * Plugins' MCP servers go into `mcpServers`, their denied tools into
 * `disallowedTools`. The tools of the runtime's own a conversation is to have
 * (`RuntimeWants.tools`) go into its arguments, for a runtime that takes them
 * (`LIMIT_TOOLS`); another has all of its own. With `skills: { root }`, the agent's skills are
 * written under `<cwd>/<root>` (where the runtime finds skills itself)
 * before each session opens and each turn starts, when they changed;
 * conversations sharing a cwd share that folder. With an `approve`, sessions open with `approvals` and
 * `userQuestions` set to `"host"` (unless the session options set them or
 * the runtime refuses them); requests are read off the session's records
 * (`describe`) and answered through `Session.answerApproval` and
 * `answerQuestion`.
 *
 * What the runtime refuses is read from its declaration
 * (`declarationOf`). The served tools' entry carries a bearer token in its
 * `headers`; a runtime that attaches no entry with a credential
 * (`mcpServerCredentials`) gets them through `bridge` instead: a stdio entry
 * with no `env` that starts the host's `mcpBridge`, the token in the
 * session's environment (`SessionOptions.env`, which the runtime's own tools
 * can read too). Without a bridge, such a runtime cannot have the tools:
 * `setTools` says so, before any session opens.
 */

import { resolve } from "node:path";
import type {
  AvailableInstallation,
  McpServer,
  Runtime,
  SessionCapabilityDeclaration,
  SessionOptions,
} from "@botiverse/oar";
import type { HostTool, ServedMcpTools } from "@botiverse/oar/mcp";
import {
  appRequestKind,
  appRequestText,
  approvalOf,
  userQuestionOf,
} from "@botiverse/oar/observe";
import type { ContextEngine } from "@rien7/agent-context";
import type {
  Attached,
  AttachMeta,
  BoundTool,
  McpServerSpec,
  RuntimeAdapter,
  RuntimeWants,
} from "@rien7/agent-kit";
import { type SkillDoc, type SkillSource, skillsHash } from "@rien7/agent-kit";
import {
  type WriteSkillsResult,
  writeSkills,
} from "@rien7/agent-kit/skills-fs";
import { limitTools, oarHost } from "./context.ts";
import { oarDefaults } from "./defaults.ts";
import { oarDriver } from "./driver.ts";
import { hostTool } from "./tools.ts";

export interface OarAdapterOptions {
  runtime: Runtime;
  installation: AvailableInstallation;
  /**
   * What the runtime declares for the installation. Default:
   * `runtime.sessionCapabilities(installation)`. The runtime's static
   * `refusedSessionOptions` go under it either way (`declarationOf`).
   */
  declaration?: SessionCapabilityDeclaration;
  /** A conversation's session options (cwd, model…); `meta.session` (a profile's) is laid over them, then its MCP servers are added. */
  sessionOptions(conversation: string, meta?: AttachMeta): SessionOptions;
  /** Serve tools over MCP; absent: sessions get none (tools are still callable). */
  serve?: (o: { name: string; tools: HostTool[] }) => Promise<ServedMcpTools>;
  /** The MCP server's name in sessions. Default: oarDefaults.adapter.serverName. */
  serverName?: string;
  /**
   * How to start this host's `mcpBridge` (its own program, say, with an
   * argument that has it run `runMcpBridge`), for a runtime that refuses MCP
   * entries with credentials and takes stdio ones. The served URL goes
   * after `args`. Absent: such a runtime cannot have the served tools.
   */
  bridge?: { command: string; args?: readonly string[] };
  /** See `surfaceFromOar`. Default: oarDefaults.surface.prefer. */
  prefer?: "replace" | "append";
  window?: number;
  /** Whether a failed resume means the session is gone. Default: `resumeGone` (see it). */
  gone?: (error: unknown) => boolean;
  /** Images as files, for a session that takes none. Default: oarDefaults.host.imagesText. */
  imagesText?: (paths: readonly string[]) => string;
  /**
   * Where this runtime finds skills itself, relative to a session's cwd
   * (`.claude/skills`, `.agents/skills`…: the host knows its runtime).
   * Absent: the kit lists skills in the opening and gives `skill_read`.
   */
  skills?: {
    root: string;
    /** What a write did, or why it failed. */
    onWrite?: (
      dir: string,
      result: WriteSkillsResult | { error: unknown },
    ) => void;
  };
}

export function oarAdapter(o: OarAdapterOptions): RuntimeAdapter {
  const served = new Map<string, ServedMcpTools>();
  const metas = new Map<string, AttachMeta | undefined>();
  const wanted = new Map<string, RuntimeWants>();
  const place = o.skills ? skillPlacer(o.skills) : null;
  const declaration = declarationOf(o.runtime, o.installation, o.declaration);
  const refused = declaration.refusedSessionOptions ?? {};
  const via = servedVia(declaration, o.bridge);
  const dirOf = (conversation: string) => {
    if (!o.skills) return null;
    const meta = metas.get(conversation);
    const over = meta?.session as Partial<SessionOptions> | undefined;
    const cwd = over?.cwd ?? o.sessionOptions(conversation, meta).cwd;
    return resolve(cwd, o.skills.root);
  };
  const placeFor = async (conversation: string) => {
    const dir = dirOf(conversation);
    const skills = wanted.get(conversation)?.skills;
    if (place && dir) await place(dir, conversation, skills ?? null);
  };
  const inner = oarHost({
    runtime: o.runtime,
    installation: o.installation,
    declaration,
    ...(o.prefer ? { prefer: o.prefer } : {}),
    ...(o.window === undefined ? {} : { window: o.window }),
    ...(o.gone ? { gone: o.gone } : {}),
    ...(o.imagesText ? { imagesText: o.imagesText } : {}),
    options: (conversation) => {
      const meta = metas.get(conversation);
      const over = meta?.session;
      const base: SessionOptions = {
        ...o.sessionOptions(conversation, meta),
        ...(over && typeof over === "object" ? (over as SessionOptions) : {}),
      };
      const s = served.get(conversation);
      const own = s && via ? attachServed(s.server, via) : null;
      const w = wanted.get(conversation);
      const mcp = [
        ...(base.mcpServers ?? []),
        ...(w?.mcp ?? []).map(toMcp),
        ...(own ? [own.server] : []),
      ];
      const deny = [...(base.disallowedTools ?? []), ...(w?.deny ?? [])];
      // The host answers, where the runtime lets it and the host did not choose otherwise.
      const approvals =
        w?.host && base.approvals === undefined && !refused.approvals;
      const questions =
        w?.host && base.userQuestions === undefined && !refused.userQuestions;
      return {
        ...base,
        ...(own?.env ? { env: { ...base.env, ...own.env } } : {}),
        ...(mcp.length ? { mcpServers: mcp } : {}),
        ...(deny.length ? { disallowedTools: [...new Set(deny)] } : {}),
        ...(approvals ? { approvals: "host" as const } : {}),
        ...(questions ? { userQuestions: "host" as const } : {}),
        ...(w?.tools === undefined
          ? {}
          : limitTools(o.runtime, declaration, w.tools, base)),
      };
    },
  });
  // Skills go in before the runtime looks: at open, resume, and each turn.
  const host: typeof inner = {
    ...inner,
    open: async (r) => {
      await placeFor(r.conversation);
      return inner.open(r);
    },
    ...(inner.resume
      ? {
          resume: async (r) => {
            await placeFor(r.conversation);
            return inner.resume?.(r);
          },
        }
      : {}),
    send: async (r) => {
      await placeFor(r.conversation);
      return inner.send(r);
    },
  };
  // Each conversation's tools by name: a served handler calls the newest binding.
  const bindings = new Map<string, Map<string, BoundTool>>();
  const signs = new Map<string, string>();
  const hostTools = (conversation: string, tools: readonly BoundTool[]) => {
    const now = new Map(tools.map((b) => [b.tool.name, b]));
    bindings.set(conversation, now);
    return tools.map((b) =>
      hostTool(b.tool, (input, { signal }) => {
        const current = bindings.get(conversation)?.get(b.tool.name) ?? b;
        return current.call(input, { signal });
      }),
    );
  };
  return {
    // What the runtime refuses it cannot carry: the kit says so when it assembles.
    carries: {
      ...(refused.mcpServers ? {} : { mcp: true as const }),
      ...(refused.disallowedTools ? {} : { deny: true as const }),
      ...(o.skills ? { skills: true as const } : {}),
      ...(limitTools(o.runtime, declaration, "none")
        ? { tools: true as const }
        : {}),
    },
    attach(conversation, meta, wants): Attached {
      metas.set(conversation, meta);
      if (wants) wanted.set(conversation, wants);
      let engine: ContextEngine | null = null;
      const live = async () => {
        const id = engine ? await engine.session(conversation) : null;
        return id ? host.live(id) : undefined;
      };
      return {
        host,
        driver(e) {
          engine = e;
          return oarDriver({
            engine: e,
            live: host.live,
            conversation,
            ...(o.imagesText ? { imagesText: o.imagesText } : {}),
          });
        },
        async setTools(tools) {
          if (!o.serve) return;
          if (!via && tools.length) throw unservable(declaration);
          const s = served.get(conversation);
          const host = hostTools(conversation, tools);
          // The same set again changes nothing the runtime sees: it is not told.
          const sign = toolsSign(host);
          if (s && signs.get(conversation) === sign) return;
          if (s) s.setTools(host);
          else if (tools.length)
            served.set(
              conversation,
              await o.serve({
                name: o.serverName ?? oarDefaults.adapter.serverName,
                tools: host,
              }),
            );
          else return;
          signs.set(conversation, sign);
        },
        async describe(requestId) {
          const session = await live();
          const rec = session
            ?.records()
            .find((r) => r.kind === "request" && r.id === requestId);
          const body =
            rec?.kind === "request" && rec.body.kind === "native"
              ? rec.body
              : null;
          if (!body) return { kind: "approval" };
          const kind = appRequestKind(body.type, body.native);
          if (kind === "service") return null;
          if (kind === "question") {
            const q = userQuestionOf(body.type, body.native);
            if (q) return { kind: "question", questions: q.questions };
          }
          const a = approvalOf(body.type, body.native);
          const text = appRequestText(body.type, body.native);
          return {
            kind: "approval",
            ...(text
              ? { text }
              : a?.action.title
                ? { text: a.action.title }
                : {}),
            ...(a?.action.toolName ? { tool: a.action.toolName } : {}),
            ...(a?.action.input === undefined ? {} : { input: a.action.input }),
          };
        },
        async answerQuestion(requestId, answer) {
          const session = await live();
          if (!session?.answerQuestion)
            throw new Error(
              'the session cannot answer questions (open it with userQuestions: "host")',
            );
          const out = await session.answerQuestion(
            requestId,
            "declined" in answer
              ? {
                  kind: "declined",
                  ...(answer.reason ? { reason: answer.reason } : {}),
                }
              : { kind: "answered", answers: answer.answers },
          );
          if (out.kind !== "answered")
            throw new Error(
              `question ${requestId}: ${out.code}, ${out.reason}`,
            );
        },
        async answer(requestId, decision) {
          const session = await live();
          if (!session?.answerApproval)
            throw new Error(
              'the session cannot answer approvals (open it with approvals: "host")',
            );
          const out = await session.answerApproval(
            requestId,
            decision === "allow" ? { kind: "allow_once" } : { kind: "reject" },
          );
          if (out.kind !== "answered")
            throw new Error(
              `approval ${requestId}: ${out.code}, ${out.reason}`,
            );
        },
        async close() {
          const session = engine ? await engine.session(conversation) : null;
          if (session) await host.close(session).catch(() => undefined);
          await served.get(conversation)?.close();
          served.delete(conversation);
          bindings.delete(conversation);
          signs.delete(conversation);
          const dir = dirOf(conversation);
          metas.delete(conversation);
          wanted.delete(conversation);
          if (place && dir) await place(dir, conversation, null);
        },
      };
    },
  };
}

/**
 * A runtime's declaration for one installation with its static
 * `refusedSessionOptions` and `manualCompaction` under it, as oar's
 * `installedSessionCapabilities` gives it (without loading oar's root
 * entry): a runtime made without `defineRuntime` declares them only there.
 * `given`, when there is one, stands in for `runtime.sessionCapabilities`.
 */
export function declarationOf(
  runtime: Pick<
    Runtime,
    "sessionCapabilities" | "refusedSessionOptions" | "manualCompaction"
  >,
  installation: AvailableInstallation,
  given?: SessionCapabilityDeclaration,
): SessionCapabilityDeclaration {
  const declared = given ?? runtime.sessionCapabilities?.(installation) ?? {};
  const refused = {
    ...runtime.refusedSessionOptions,
    ...declared.refusedSessionOptions,
  };
  const manualCompaction =
    declared.manualCompaction ?? runtime.manualCompaction;
  return {
    ...declared,
    ...(Object.keys(refused).length ? { refusedSessionOptions: refused } : {}),
    ...(manualCompaction === undefined ? {} : { manualCompaction }),
  };
}

/** How served tools reach the runtime: their entry as it is, through a bridge, or (null) not at all. */
type ServedVia =
  | { kind: "entry" }
  | { kind: "bridge"; command: string; args: readonly string[] };

function servedVia(
  declaration: SessionCapabilityDeclaration,
  bridge: OarAdapterOptions["bridge"],
): ServedVia | null {
  const refused = declaration.refusedSessionOptions ?? {};
  if (refused.mcpServers !== undefined) return null;
  if (refused.mcpServerCredentials === undefined) return { kind: "entry" };
  const stdio = declaration.mcpTransports?.includes("stdio") ?? true;
  if (!bridge || !stdio || refused.env !== undefined) return null;
  return { kind: "bridge", command: bridge.command, args: bridge.args ?? [] };
}

/** The served entry as the runtime takes it, and what goes into the session's environment for it. */
function attachServed(
  server: McpServer,
  via: ServedVia,
): { server: McpServer; env?: Record<string, string> } {
  if (via.kind === "entry" || !("url" in server)) return { server };
  const authorization = Object.entries(server.headers ?? {}).find(
    ([k]) => k.toLowerCase() === "authorization",
  )?.[1];
  return {
    server: {
      name: server.name,
      command: via.command,
      args: [...via.args, server.url],
    },
    ...(authorization
      ? { env: { [oarDefaults.adapter.bridgeEnv]: authorization } }
      : {}),
  };
}

/** Why the runtime cannot have the served tools. */
function unservable(declaration: SessionCapabilityDeclaration): Error {
  const refused = declaration.refusedSessionOptions ?? {};
  const why =
    refused.mcpServers !== undefined
      ? `it attaches no MCP servers (${refused.mcpServers})`
      : `it attaches no MCP server with a credential (${refused.mcpServerCredentials}), and there is no bridge it takes`;
  return Object.assign(
    new Error(`the runtime cannot have the agent's tools: ${why}`),
    { failure: "refused" },
  );
}

/** What the runtime is shown of a set of tools: names, descriptions, schemas, annotations. */
const toolsSign = (tools: readonly HostTool[]): string =>
  JSON.stringify(
    tools.map((t) => [t.name, t.description, t.inputSchema, t.annotations]),
  );

const toMcp = (m: McpServerSpec): McpServer =>
  "url" in m
    ? {
        name: m.name,
        type: "http",
        url: m.url,
        ...(m.headers ? { headers: m.headers } : {}),
      }
    : {
        name: m.name,
        command: m.command,
        ...(m.args ? { args: m.args } : {}),
        ...(m.env ? { env: m.env } : {}),
      };

/**
 * Keeps each skills folder holding the union of what the conversations
 * using it want; writes only when that changed.
 */
function skillPlacer(o: NonNullable<OarAdapterOptions["skills"]>) {
  const users = new Map<string, Map<string, SkillSource>>();
  const last = new Map<string, string>();
  let chain: Promise<unknown> = Promise.resolve();
  return (dir: string, conversation: string, skills: SkillSource | null) => {
    const run = chain.then(async () => {
      const u = users.get(dir) ?? new Map<string, SkillSource>();
      users.set(dir, u);
      if (skills) u.set(conversation, skills);
      else u.delete(conversation);
      try {
        const sources = [...u.values()];
        const lists = await Promise.all(sources.map((s) => s.list()));
        const hash = skillsHash(lists.flat());
        if (last.get(dir) === hash) return;
        const docs = new Map<string, SkillDoc>();
        for (const [i, s] of sources.entries())
          for (const m of lists[i] ?? []) {
            if (docs.has(m.name)) continue;
            const d = await s.read(m.name);
            if (d) docs.set(d.name, d);
          }
        const result = await writeSkills(dir, [...docs.values()]);
        last.set(dir, hash);
        o.onWrite?.(dir, result);
      } catch (error) {
        o.onWrite?.(dir, { error });
      }
    });
    chain = run.catch(() => undefined);
    return run;
  };
}
