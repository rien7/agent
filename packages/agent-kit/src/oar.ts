/**
 * The kit on oar: one `oarHost` per adapter, sessions per conversation,
 * tools served over MCP (`serve`, e.g. `serveMcpTools`) into each
 * conversation's session options.
 */

import type {
  AvailableInstallation,
  Runtime,
  SessionCapabilityDeclaration,
  SessionOptions,
} from "@botiverse/oar";
import type { HostTool, ServedMcpTools } from "@botiverse/oar/mcp";
import type { ContextEngine } from "@rien7/agent-context";
import { oarHost } from "@rien7/agent-context/oar";
import { oarDriver } from "@rien7/agent-run/oar";
import { toHostTools } from "@rien7/agent-tools/oar";
import type {
  Attached,
  AttachMeta,
  BoundTool,
  RuntimeAdapter,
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
      return s
        ? { ...base, mcpServers: [...(base.mcpServers ?? []), s.server] }
        : base;
    },
  });
  const hostTools = (tools: readonly BoundTool[]): HostTool[] =>
    tools.flatMap((b) => toHostTools([b.tool], { scope: () => b.scope() }));
  return {
    attach(conversation, meta): Attached {
      metas.set(conversation, meta);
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
        async close() {
          const session = engine ? await engine.session(conversation) : null;
          if (session) await host.close(session).catch(() => undefined);
          await served.get(conversation)?.close();
          served.delete(conversation);
          metas.delete(conversation);
        },
      };
    },
  };
}
