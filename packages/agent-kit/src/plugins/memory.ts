/**
 * Memory: the agent's notes (`@rien7/agent-memory`) as stable context, its
 * tools (writes attributed to the turn), and its notes readable by ref.
 */

import type { SearchIndex } from "@rien7/agent-index";
import {
  createMemoryStore,
  type MemorySpace,
  type MemoryStore,
  memoryResolver,
  memorySource,
  memoryTools,
  openMemory,
} from "@rien7/agent-memory";
import type { AgentPlugin } from "../types.ts";

export interface MemoryPluginOptions {
  /** An open space; else one over `store` (default in memory). */
  space?: MemorySpace;
  store?: MemoryStore;
  /** Search the notes through this index. */
  index?: SearchIndex;
  prefix?: string;
}

export interface MemoryPlugin extends AgentPlugin {
  /** The space, once set up. */
  space(): MemorySpace;
}

export function memory(options: MemoryPluginOptions = {}): MemoryPlugin {
  let space: MemorySpace | null = options.space ?? null;
  return {
    name: "memory",
    space: () => {
      if (!space) throw new Error("memory is not set up");
      return space;
    },
    setup(ctx) {
      space ??= openMemory({
        store: options.store ?? createMemoryStore(),
        clock: ctx.now,
      });
      const s = space;
      return {
        sources: [memorySource(s)],
        resolvers: [memoryResolver(s)],
        owns: { memory: true },
        tools: [
          {
            tools: memoryTools(s, {
              ...(options.index ? { index: options.index } : {}),
              ...(options.prefix === undefined
                ? {}
                : { prefix: options.prefix }),
            }),
            scope: (t) => ({
              attribution: {
                kind: "turn" as const,
                id: t.turn,
                author: "agent" as const,
                at: ctx.now().toISOString(),
              },
            }),
          },
        ],
      };
    },
  };
}
