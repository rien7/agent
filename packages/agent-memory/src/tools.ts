/**
 * Tool view: the memory as tools, for agents without a file system (or when
 * the host prefers tools). The same definitions work on the live space and
 * on an upkeep job's staged copy.
 *
 * Tools are `@rien7/agent/tools` definitions: schemas checked before the
 * handler, errors with codes (the old reason in `details.reason`), the
 * attribution from the call's scope. Descriptions are short and mechanical.
 * `edit` is an exact string replacement, the way runtimes' own Edit tools
 * work, so models already know how to use it.
 */

import { type SearchIndex, syncIndex } from "@rien7/agent-index";
import {
  defineTool,
  type Facts,
  fail,
  ok,
  s,
  type Tool,
  type ToolResult,
} from "@rien7/agent-tools";
import { defaultLayout, type Layout } from "./core/catalog.ts";
import type { Attribution } from "./core/lineage.ts";
import { memoryDefaults } from "./defaults.ts";
import { memoryCorpus } from "./index-corpus.ts";
import { inLayout, type MemorySpace, type Stage } from "./space.ts";

/** Who a write is attributed to: the binding supplies it per call. */
export interface MemoryScope {
  attribution: Attribution;
}

export type MemoryTool = Tool<MemoryScope>;

/** What the tools need from wherever the documents are. */
interface Access {
  keys(): Promise<string[]>;
  get(key: string): Promise<{ content: string; version?: number } | null>;
  put(
    key: string,
    content: string | null,
    attribution: Attribution,
    base?: number,
  ): Promise<ToolResult>;
  search?(q: string, limit: number): Promise<unknown[]>;
}

/** Facts about a call on one document: its key, the version written or read, why it failed. */
const docFacts = (input: { key?: unknown }, r: ToolResult): Facts => {
  const key = typeof input.key === "string" ? input.key : "";
  if (r.ok) {
    const v = (r.value as { version?: unknown } | null)?.version;
    return { key, ...(typeof v === "number" ? { version: v } : {}) };
  }
  const d = r.error.details as
    | { reason?: unknown; current?: unknown; violations?: unknown }
    | undefined;
  return {
    key,
    ...(typeof d?.reason === "string" ? { reason: d.reason } : {}),
    ...(typeof d?.current === "number" || d?.current === null
      ? { current: d.current as number | null }
      : {}),
    ...(Array.isArray(d?.violations)
      ? { violations: d.violations.length }
      : {}),
  };
};

const keyField = s
  .string({ min: 1 })
  .describe("Document key, e.g. MEMORY.md or notes/<name>.md");

function build(access: Access, prefix: string): MemoryTool[] {
  const tools: MemoryTool[] = [
    defineTool({
      name: `${prefix}list`,
      description: "List memory documents.",
      input: s.object({}),
      effect: "read",
      idempotent: true,
      observe: (_input, r) =>
        r.ok ? { count: (r.value as unknown[]).length } : undefined,
      run: async () => ok(await access.keys()),
    }),
    defineTool({
      name: `${prefix}read`,
      description: "Read one memory document.",
      input: s.object({ key: keyField }),
      effect: "read",
      idempotent: true,
      observe: docFacts,
      run: async ({ key }) => {
        const doc = await access.get(key);
        return doc
          ? ok({ key, ...doc })
          : fail("not_found", `no document ${key}`);
      },
    }),
    defineTool({
      name: `${prefix}write`,
      description:
        "Create or replace a memory document. Pass the version you read to avoid overwriting a newer one.",
      input: s.object({
        key: keyField,
        content: s.string(),
        version: s.integer({ min: 0 }).optional(),
      }),
      effect: "write",
      observe: docFacts,
      run: ({ key, content, version }, ctx: { scope: MemoryScope }) =>
        access.put(key, content, ctx.scope.attribution, version),
    }),
    defineTool({
      name: `${prefix}edit`,
      description:
        "Replace an exact string in a memory document. It must occur once unless all is true.",
      input: s.object({
        key: keyField,
        old: s.string({ min: 1 }),
        new: s.string(),
        all: s.boolean().optional(),
      }),
      effect: "write",
      observe: docFacts,
      run: async (args, ctx: { scope: MemoryScope }) => {
        const doc = await access.get(args.key);
        if (!doc) return fail("not_found", `no document ${args.key}`);
        const count = doc.content.split(args.old).length - 1;
        if (count === 0)
          return fail("not_found", "the old text does not occur", {
            retry: "fix_input",
            details: { reason: "old_not_found" },
          });
        if (count > 1 && args.all !== true)
          return fail(
            "conflict",
            `the old text occurs ${count} times; make it unique or pass all`,
            {
              details: { reason: "old_not_unique", count },
            },
          );
        const next =
          args.all === true
            ? doc.content.split(args.old).join(args.new)
            : doc.content.replace(args.old, () => args.new);
        return access.put(args.key, next, ctx.scope.attribution, doc.version);
      },
    }),
    defineTool({
      name: `${prefix}delete`,
      description: "Delete a memory document (recoverable).",
      input: s.object({
        key: keyField,
        version: s.integer({ min: 1 }).optional(),
      }),
      effect: "destructive",
      observe: docFacts,
      run: ({ key, version }, ctx: { scope: MemoryScope }) =>
        access.put(key, null, ctx.scope.attribution, version),
    }),
  ];
  if (access.search) {
    const search = access.search;
    tools.push(
      defineTool({
        name: `${prefix}search`,
        description:
          "Search memory lines. Every space-separated term must occur in the line.",
        input: s.object({
          q: s.string({ min: 1 }),
          limit: s.integer({ min: 1, max: 100 }).optional(),
        }),
        effect: "read",
        idempotent: true,
        observe: (_input, r) => {
          if (!r.ok) return undefined;
          const hits = r.value as { key?: unknown }[];
          return {
            hits: hits.length,
            keys: [
              ...new Set(
                hits.flatMap((h) => (typeof h.key === "string" ? [h.key] : [])),
              ),
            ],
          };
        },
        run: async ({ q, limit }) =>
          ok(await search(q, limit ?? memoryDefaults.tools.searchLimit)),
      }),
    );
  }
  return tools;
}

const outside = (key: string) =>
  fail("invalid_input", `${key} is outside the memory layout`, {
    issues: [{ path: "key", message: "outside the memory layout" }],
    details: { reason: "outside_layout", key },
  });

/**
 * Tools over the live memory: every write goes through `space.apply`.
 *
 * With an `index`, search syncs it first (only changed notes are re-read)
 * and returns lines with their author and time; otherwise it falls back to
 * the store's own search, when the store has one.
 */
export function memoryTools(
  space: MemorySpace,
  options: { prefix?: string; index?: SearchIndex; source?: string } = {},
): MemoryTool[] {
  const layout = space.policy.layout;
  const index = options.index;
  const corpus = index
    ? memoryCorpus(space, options.source ? { source: options.source } : {})
    : null;
  const storeSearch = space.store.search;
  const search =
    index && corpus
      ? async (q: string, limit: number) => {
          await syncIndex(index, corpus);
          const hits = await index.search({
            text: q,
            sources: [corpus.source],
            limit,
          });
          return hits.map((h) => ({
            key: h.key,
            line: h.attrs?.line ?? null,
            text: h.text,
            ...(h.attrs?.author ? { author: h.attrs.author } : {}),
            ...(h.at ? { at: h.at } : {}),
          }));
        }
      : storeSearch
        ? (q: string, limit: number) =>
            storeSearch.call(space.store, q, { limit })
        : undefined;
  return build(
    {
      keys: async () => [...(await space.load()).snapshot.keys()].sort(),
      get: async (key) => {
        const doc = await space.store.read(key);
        return doc && !doc.deleted
          ? { content: doc.content, version: doc.version }
          : null;
      },
      put: async (key, content, attribution, base) => {
        if (!inLayout(key, layout)) return outside(key);
        const r = await space.write(
          key,
          content,
          attribution,
          base === undefined ? {} : { bases: new Map([[key, base]]) },
        );
        if (r.ok) return ok({ key, version: r.docs[0]?.version ?? null });
        if (r.reason === "guard")
          return fail("held", "the change was held by the memory guard", {
            details: { violations: r.violations },
          });
        if (r.reason === "conflict")
          return fail(
            "conflict",
            "the document changed since it was read; read it again",
            {
              details: { current: r.current?.version ?? null },
            },
          );
        return fail("denied", "the change was rejected", { details: r.detail });
      },
      ...(search ? { search } : {}),
    },
    options.prefix ?? memoryDefaults.tools.prefix,
  );
}

/** Tools over a job's staged copy: changes stay in `stage.files` until `stage.finish`. */
export function stageTools(
  stage: Stage,
  options: { layout?: Layout; prefix?: string } = {},
): MemoryTool[] {
  const layout = options.layout ?? defaultLayout;
  return build(
    {
      keys: async () => [...stage.files.keys()].sort(),
      get: async (key) => {
        const content = stage.files.get(key);
        return content === undefined ? null : { content };
      },
      put: async (key, content) => {
        if (!inLayout(key, layout)) return outside(key);
        if (content === null) {
          if (!stage.files.delete(key))
            return fail("not_found", `no document ${key}`);
        } else stage.files.set(key, content);
        return ok({ key });
      },
      search: async (q, limit) => {
        const needle = q.toLowerCase();
        const hits: unknown[] = [];
        for (const [key, text] of [...stage.files].sort(([a], [b]) =>
          a.localeCompare(b),
        )) {
          text.split("\n").forEach((line, i) => {
            if (line.toLowerCase().includes(needle))
              hits.push({ key, line: i, text: line });
          });
        }
        return hits.slice(0, limit);
      },
    },
    options.prefix ?? memoryDefaults.tools.prefix,
  );
}
