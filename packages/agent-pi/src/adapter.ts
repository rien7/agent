/**
 * The kit on pi: one `piHost` per adapter, a pi `Agent` per session, the
 * kit's bound tools given to it as pi tools (in-process: no MCP server).
 * It only carries calls: the kit has bound them (scope, policies,
 * approval, events).
 *
 * pi's agent loop has no tools of its own, no MCP client, no skills and no
 * permission requests, so the adapter carries none of them except `deny`
 * and `tools` (there is nothing of its own to disable): a plugin that hands it MCP
 * servers fails assembly (serve them through the kit, `mcpPlugin`), and the
 * kit lists skills in the opening and gives `skill_read`.
 *
 * `meta.session` (a profile's) is laid over the conversation's session
 * options: `{ model, thinkingLevel }`, say.
 */

import type { AgentTool } from "@earendil-works/pi-agent-core";
import type { ContextEngine } from "@rien7/agent-context";
import type {
  Attached,
  AttachMeta,
  BoundTool,
  RuntimeAdapter,
} from "@rien7/agent-kit";
import { piDriver } from "./driver.ts";
import { type PiSessionOptions, type PiStore, piHost } from "./host.ts";

export interface PiAdapterOptions {
  /** A conversation's session options (model…); `meta.session` is laid over them. */
  session(conversation: string, meta?: AttachMeta): PiSessionOptions;
  /** Where transcripts are kept, so sessions resume after a restart (the kit's `kv`); default in memory. */
  store?: PiStore;
  now?: () => number;
  /** A transcript that could not be saved, or that was repaired as its session resumed (the run goes on). Default: piDefaults.host.onError. */
  onError?: (error: unknown) => void;
}

/** A kit tool as a pi tool: its schema, and its outcome as the model reads it. */
export function piTool(b: BoundTool): AgentTool {
  const t = b.tool;
  return {
    name: t.name,
    label: t.title ?? t.name,
    description: t.description,
    parameters: t.input.json(),
    async execute(toolCallId, params, signal) {
      const { result, text } = await b.call(params, {
        callId: toolCallId,
        ...(signal ? { signal } : {}),
      });
      return {
        content: [
          { type: "text", text },
          ...(result.ok ? (result.parts ?? []) : []).map((p) => ({
            type: "image" as const,
            data: p.data,
            mimeType: p.mediaType,
          })),
        ],
        details: undefined,
        ...(result.ok ? {} : { isError: true }),
      };
    },
  };
}

/** The adapter, and its host (the live pi sessions, for the host's own use). */
export interface PiAdapter extends RuntimeAdapter {
  readonly host: ReturnType<typeof piHost>;
}

export function piAdapter(o: PiAdapterOptions): PiAdapter {
  const metas = new Map<string, AttachMeta | undefined>();
  const tools = new Map<string, AgentTool[]>();
  const host = piHost({
    options: (conversation) => {
      const meta = metas.get(conversation);
      const over = meta?.session;
      return {
        ...o.session(conversation, meta),
        ...(over && typeof over === "object"
          ? (over as Partial<PiSessionOptions>)
          : {}),
      };
    },
    tools: (conversation) => tools.get(conversation) ?? [],
    ...(o.store ? { store: o.store } : {}),
    ...(o.now ? { now: o.now } : {}),
    ...(o.onError ? { onError: o.onError } : {}),
  });
  return {
    host,
    carries: { deny: true, tools: true },
    attach(conversation, meta): Attached {
      metas.set(conversation, meta);
      let engine: ContextEngine | null = null;
      return {
        host,
        driver(e) {
          engine = e;
          return piDriver({
            engine: e,
            live: host.live,
            conversation,
            ...(o.now ? { now: o.now } : {}),
          });
        },
        async setTools(bound) {
          const list = bound.map(piTool);
          tools.set(conversation, list);
          // pi tells the model what changed before its next request.
          for (const s of host.sessionsOf(conversation))
            s.agent.state.tools = list;
        },
        async close() {
          const session = engine ? await engine.session(conversation) : null;
          if (session) await host.close(session).catch(() => undefined);
          metas.delete(conversation);
          tools.delete(conversation);
        },
      };
    },
  };
}
