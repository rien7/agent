/**
 * Tool view: the memory as tools, for agents without a file system (or when
 * the host prefers tools). The same definitions work on the live space and
 * on an upkeep job's staged copy.
 *
 * Definitions carry a JSON Schema and a handler; descriptions are short and
 * mechanical, and hosts are expected to replace them with their own copy.
 * `edit` is an exact string replacement, the way runtimes' own Edit tools
 * work, so models already know how to use it.
 */

import { type SearchIndex, syncIndex } from "@rien7/agent-index";
import { defaultLayout, type Layout } from "./core/catalog.ts";
import type { Attribution } from "./core/lineage.ts";
import { memoryCorpus } from "./index-corpus.ts";
import { inLayout, type MemorySpace, type Stage } from "./space.ts";

export interface ToolDef<A = Record<string, unknown>> {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  call(args: A, ctx: { attribution: Attribution }): Promise<ToolResult>;
}

export type ToolResult =
  | { ok: true; value: unknown }
  | { ok: false; error: string; detail?: unknown };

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

const str = { type: "string" } as const;
const schema = (properties: Record<string, unknown>, required: string[]) => ({
  type: "object",
  properties,
  required,
  additionalProperties: false,
});

function build(access: Access, prefix: string): ToolDef[] {
  const tools: ToolDef[] = [
    {
      name: `${prefix}list`,
      description: "List memory documents.",
      inputSchema: schema({}, []),
      call: async () => ({ ok: true, value: await access.keys() }),
    },
    {
      name: `${prefix}read`,
      description: "Read one memory document.",
      inputSchema: schema({ key: str }, ["key"]),
      call: async (args) => {
        const doc = await access.get(String(args.key));
        return doc
          ? { ok: true, value: { key: args.key, ...doc } }
          : { ok: false, error: "not_found" };
      },
    },
    {
      name: `${prefix}write`,
      description:
        "Create or replace a memory document. Pass the version you read to avoid overwriting a newer one.",
      inputSchema: schema(
        { key: str, content: str, version: { type: "integer", minimum: 0 } },
        ["key", "content"],
      ),
      call: async (args, { attribution }) =>
        access.put(
          String(args.key),
          String(args.content),
          attribution,
          typeof args.version === "number" ? args.version : undefined,
        ),
    },
    {
      name: `${prefix}edit`,
      description:
        "Replace an exact string in a memory document. It must occur once unless all is true.",
      inputSchema: schema(
        { key: str, old: str, new: str, all: { type: "boolean" } },
        ["key", "old", "new"],
      ),
      call: async (args, { attribution }) => {
        const key = String(args.key);
        const doc = await access.get(key);
        if (!doc) return { ok: false, error: "not_found" };
        const old = String(args.old);
        if (old === "") return { ok: false, error: "empty_old" };
        const count = doc.content.split(old).length - 1;
        if (count === 0) return { ok: false, error: "old_not_found" };
        if (count > 1 && args.all !== true)
          return { ok: false, error: "old_not_unique", detail: { count } };
        const next =
          args.all === true
            ? doc.content.split(old).join(String(args.new))
            : doc.content.replace(old, () => String(args.new));
        return access.put(key, next, attribution, doc.version);
      },
    },
    {
      name: `${prefix}delete`,
      description: "Delete a memory document (recoverable).",
      inputSchema: schema(
        { key: str, version: { type: "integer", minimum: 1 } },
        ["key"],
      ),
      call: async (args, { attribution }) =>
        access.put(
          String(args.key),
          null,
          attribution,
          typeof args.version === "number" ? args.version : undefined,
        ),
    },
  ];
  if (access.search) {
    const search = access.search;
    tools.push({
      name: `${prefix}search`,
      description:
        "Search memory lines. Every space-separated term must occur in the line.",
      inputSchema: schema(
        { q: str, limit: { type: "integer", minimum: 1, maximum: 100 } },
        ["q"],
      ),
      call: async (args) => ({
        ok: true,
        value: await search(
          String(args.q),
          typeof args.limit === "number" ? args.limit : 20,
        ),
      }),
    });
  }
  return tools;
}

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
): ToolDef[] {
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
        if (!inLayout(key, layout))
          return { ok: false, error: "outside_layout", detail: { key } };
        const r = await space.write(
          key,
          content,
          attribution,
          base === undefined ? {} : { bases: new Map([[key, base]]) },
        );
        if (r.ok)
          return {
            ok: true,
            value: { key, version: r.docs[0]?.version ?? null },
          };
        if (r.reason === "guard")
          return { ok: false, error: "held", detail: r.violations };
        if (r.reason === "conflict")
          return {
            ok: false,
            error: "conflict",
            detail: { current: r.current?.version ?? null },
          };
        return { ok: false, error: "rejected", detail: r.detail };
      },
      ...(search ? { search } : {}),
    },
    options.prefix ?? "memory_",
  );
}

/** Tools over a job's staged copy: changes stay in `stage.files` until `stage.finish`. */
export function stageTools(
  stage: Stage,
  options: { layout?: Layout; prefix?: string } = {},
): ToolDef[] {
  const layout = options.layout ?? defaultLayout;
  return build(
    {
      keys: async () => [...stage.files.keys()].sort(),
      get: async (key) => {
        const content = stage.files.get(key);
        return content === undefined ? null : { content };
      },
      put: async (key, content) => {
        if (!inLayout(key, layout))
          return { ok: false, error: "outside_layout", detail: { key } };
        if (content === null) {
          if (!stage.files.delete(key))
            return { ok: false, error: "not_found" };
        } else stage.files.set(key, content);
        return { ok: true, value: { key } };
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
    options.prefix ?? "memory_",
  );
}
