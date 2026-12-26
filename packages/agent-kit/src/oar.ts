/**
 * The kit on oar: one `oarHost` per adapter, sessions per conversation,
 * tools served over MCP (`serve`, e.g. `serveMcpTools`) into each
 * conversation's session options. It only carries calls: the kit has bound
 * them (scope, policies, approval, events).
 *
 * Plugins' MCP servers go into `mcpServers`, their denied tools into
 * `disallowedTools`. Runtime permission requests are answered through
 * `Session.answerApproval`, which oar offers with `approvals: "host"` in the
 * session options.
 */

import type {
  AvailableInstallation,
  McpServer,
  Runtime,
  SessionCapabilityDeclaration,
  SessionOptions,
} from "@botiverse/oar";
import type { HostTool, ServedMcpTools } from "@botiverse/oar/mcp";
import type { ContextEngine } from "@rien7/agent-context";
import { oarHost } from "@rien7/agent-context/oar";
import { oarDriver } from "@rien7/agent-run/oar";
import { hostTool } from "@rien7/agent-tools/oar";
import type {
  Attached,
  AttachMeta,
  BoundTool,
  McpServerSpec,
  RuntimeAdapter,
  RuntimeWants,
} from "./types.ts";

export interface OarAdapterOptions {
  runtime: Runtime;
  installation: AvailableInstallation;
  declaration: SessionCapabilityDeclaration;
  /** A conversation's session options (cwd, model…); `meta.session` (a profile's) is laid over them, then its MCP servers are added. */
  sessionOptions(conversation: string, meta?: AttachMeta): SessionOptions;
  /** Serve tools over MCP; absent: sessions get none (tools are still callable). */
  serve?: (o: { name: string; tools: HostTool[] }) => Promise<ServedMcpTools>;
  /** The MCP server's name in sessions; default "agent". */
  serverName?: string;
  prefer?: "replace" | "append";
  window?: number;
}

export function oarAdapter(o: OarAdapterOptions): RuntimeAdapter {
  const served = new Map<string, ServedMcpTools>();
  const metas = new Map<string, AttachMeta | undefined>();
  const wanted = new Map<string, RuntimeWants>();
  const host = oarHost({
    runtime: o.runtime,
    installation: o.installation,
    declaration: o.declaration,
    ...(o.prefer ? { prefer: o.prefer } : {}),
    ...(o.window === undefined ? {} : { window: o.window }),
    options: (conversation) => {
      const meta = metas.get(conversation);
      const over = meta?.session;
      const base: SessionOptions = {
        ...o.sessionOptions(conversation, meta),
        ...(over && typeof over === "object" ? (over as SessionOptions) : {}),
      };
      const s = served.get(conversation);
      const w = wanted.get(conversation);
      const mcp = [
        ...(base.mcpServers ?? []),
        ...(w?.mcp ?? []).map(toMcp),
        ...(s ? [s.server] : []),
      ];
      const deny = [...(base.disallowedTools ?? []), ...(w?.deny ?? [])];
      return {
        ...base,
        ...(mcp.length ? { mcpServers: mcp } : {}),
        ...(deny.length ? { disallowedTools: [...new Set(deny)] } : {}),
      };
    },
  });
  const hostTools = (tools: readonly BoundTool[]): HostTool[] =>
    tools.map((b) =>
      hostTool(b.tool, (input, { signal }) => b.call(input, { signal })),
    );
  return {
    carries: { mcp: true, deny: true },
    attach(conversation, meta, wants): Attached {
      metas.set(conversation, meta);
      if (wants) wanted.set(conversation, wants);
      let engine: ContextEngine | null = null;
      return {
        host,
        driver(e) {
          engine = e;
          return oarDriver({ engine: e, live: host.live, conversation });
        },
        async setTools(tools) {
          if (!o.serve) return;
          const s = served.get(conversation);
          if (s) s.setTools(hostTools(tools));
          else if (tools.length)
            served.set(
              conversation,
              await o.serve({
                name: o.serverName ?? "agent",
                tools: hostTools(tools),
              }),
            );
        },
        async answer(requestId, decision) {
          const id = engine ? await engine.session(conversation) : null;
          const session = id ? host.live(id) : undefined;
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
          metas.delete(conversation);
          wanted.delete(conversation);
        },
      };
    },
  };
}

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
