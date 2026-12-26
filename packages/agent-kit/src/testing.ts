/**
 * A scripted runtime adapter for tests: each conversation gets a scripted
 * context host (`@rien7/agent-context/testing`) and a scripted driver
 * (`@rien7/agent-run/testing`); the test plays the runtime.
 */

import type { Surface } from "@rien7/agent-context/core";
import { type ScriptedHost, scriptedHost } from "@rien7/agent-context/testing";
import { type ScriptedDriver, scriptedDriver } from "@rien7/agent-run/testing";
import type { CallOutcome } from "@rien7/agent-tools";
import type {
  AttachMeta,
  BoundTool,
  RuntimeAdapter,
  RuntimeDecision,
  RuntimeWants,
} from "./types.ts";

export interface ScriptedConversation {
  host: ScriptedHost;
  driver: ScriptedDriver;
  tools: readonly BoundTool[];
  /** Call one of its tools as the runtime would. */
  call(name: string, input: unknown): Promise<CallOutcome>;
  /** What it was attached with. */
  meta: AttachMeta | undefined;
  wants: RuntimeWants | undefined;
  /** Permission requests answered, in order. */
  answers: { requestId: string; decision: RuntimeDecision }[];
  closed: boolean;
  /** Texts sent to the runtime, in order. */
  sent(): string[];
}

export interface ScriptedAdapter extends RuntimeAdapter {
  conversations: Map<string, ScriptedConversation>;
  /** Called when a conversation is attached. */
  onAttach?: (conversation: string, c: ScriptedConversation) => void;
}

const SURFACE: Surface = {
  opening: { mode: "append", refresh: "next_compaction" },
  manualCompaction: true,
  window: 128_000,
};

export function scriptedAdapter(surface: Surface = SURFACE): ScriptedAdapter {
  const a: ScriptedAdapter = {
    conversations: new Map(),
    carries: { mcp: true, deny: true },
    attach(conversation, meta, wants) {
      const host = scriptedHost(surface);
      const c: ScriptedConversation = {
        host,
        driver: scriptedDriver(),
        tools: [],
        call: async (name, input) => {
          const b = c.tools.find((t) => t.tool.name === name);
          if (!b) throw new Error(`no tool ${name} in ${conversation}`);
          return b.call(input);
        },
        meta,
        wants,
        answers: [],
        closed: false,
        sent: () => host.sends.map((x) => x.text),
      };
      a.conversations.set(conversation, c);
      a.onAttach?.(conversation, c);
      return {
        host,
        driver: () => c.driver,
        setTools: async (tools) => {
          c.tools = tools;
        },
        answer: async (requestId, decision) => {
          c.answers.push({ requestId, decision });
        },
        close: async () => {
          c.closed = true;
        },
      };
    },
  };
  return a;
}
