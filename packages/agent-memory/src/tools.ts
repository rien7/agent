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
 *
 * With `spaces`, every tool takes `space`: a space of notes beside the
 * agent's own (`memorySpaces`). It is a name, not a choice from the schema,
 * so a session's tools stay as they are while spaces come and go.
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
import { violationText } from "./core/guard.ts";
import type { Attribution } from "./core/lineage.ts";
import { memoryDefaults } from "./defaults.ts";
import { memoryCorpus } from "./index-corpus.ts";
import { inLayout, type MemorySpace, type Stage } from "./space.ts";
import type { GivenNotesLog, MemorySpaces } from "./spaces.ts";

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
  /** The session's reading and writing of it is kept, under this name. */
  given?: { log: GivenNotesLog; space: string };
}

/** Where a call's documents are, by the space it names; or why it cannot be. */
type Pick = (space: string | undefined) => Access | ToolResult;
const isAccess = (x: Access | ToolResult): x is Access => "keys" in x;

/** Facts about a call on one document: its key, the version written or read, why it failed. */
const docFacts = (
  input: { key?: unknown; space?: unknown },
  r: ToolResult,
): Facts => ({ ...inSpace(input), ...ofDoc(input, r) });

const inSpace = (input: { space?: unknown }): Facts =>
  typeof input.space === "string" ? { space: input.space } : {};

const ofDoc = (input: { key?: unknown }, r: ToolResult): Facts => {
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

const spaceField = s
  .string({ min: 1 })
  .describe("Another space of notes, by name. Without it: your own.")
  .optional();

const keyField = s
  .string({ min: 1 })
  .describe("Document key, e.g. MEMORY.md or notes/<name>.md");

function build(
  pick: Pick,
  prefix: string,
  options: { search: boolean; spaces: boolean },
): MemoryTool[] {
  // Absent from the schema without spaces, so a call never has one then.
  const where = (options.spaces ? { space: spaceField } : {}) as {
    space: typeof spaceField;
  };
  const tools: MemoryTool[] = [
    defineTool({
      name: `${prefix}list`,
      description: "List memory documents.",
      input: s.object({ ...where }),
      effect: "read",
      idempotent: true,
      observe: (input, r) =>
        r.ok
          ? { ...inSpace(input), count: (r.value as unknown[]).length }
          : undefined,
      run: async (input) => {
        const access = pick(input.space);
        if (!isAccess(access)) return access;
        await thereIn(access);
        const keys = await access.keys();
        await access.given?.log.listed(access.given.space, keys);
        return ok(keys);
      },
    }),
    defineTool({
      name: `${prefix}read`,
      description: "Read one memory document.",
      input: s.object({ key: keyField, ...where }),
      effect: "read",
      idempotent: true,
      observe: docFacts,
      run: async (input) => {
        const { key } = input;
        const access = pick(input.space);
        if (!isAccess(access)) return access;
        const there = await thereIn(access);
        const doc = await access.get(key);
        if (!doc) return fail("not_found", `no document ${key}`);
        await access.given?.log.gave(
          access.given.space,
          key,
          { version: doc.version ?? 0, text: doc.content },
          there,
        );
        return ok({ key, ...doc });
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
        ...where,
      }),
      effect: "write",
      observe: docFacts,
      run: async (input, ctx: { scope: MemoryScope }) => {
        const { key, content, version } = input;
        const access = pick(input.space);
        if (!isAccess(access)) return access;
        const there = await thereIn(access);
        const r = await access.put(
          key,
          content,
          ctx.scope.attribution,
          version,
        );
        if (r.ok)
          await access.given?.log.gave(
            access.given.space,
            key,
            { version: versionOf(r), text: content },
            there,
          );
        return r;
      },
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
        ...where,
      }),
      effect: "write",
      observe: docFacts,
      run: async (args, ctx: { scope: MemoryScope }) => {
        const access = pick(args.space);
        if (!isAccess(access)) return access;
        await thereIn(access);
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
        const r = await access.put(
          args.key,
          next,
          ctx.scope.attribution,
          doc.version,
        );
        if (r.ok)
          await access.given?.log.edited(
            access.given.space,
            args.key,
            {
              from: args.old,
              to: args.new,
              all: args.all === true,
              base: doc.version ?? 0,
            },
            { version: versionOf(r), text: next },
          );
        return r;
      },
    }),
    defineTool({
      name: `${prefix}delete`,
      description: "Delete a memory document (recoverable).",
      input: s.object({
        key: keyField,
        version: s.integer({ min: 1 }).optional(),
        ...where,
      }),
      effect: "destructive",
      observe: docFacts,
      run: async (input, ctx: { scope: MemoryScope }) => {
        const { key, version } = input;
        const access = pick(input.space);
        if (!isAccess(access)) return access;
        const there = await thereIn(access);
        const r = await access.put(key, null, ctx.scope.attribution, version);
        if (r.ok)
          await access.given?.log.gave(access.given.space, key, null, there);
        return r;
      },
    }),
  ];
  if (options.search) {
    tools.push(
      defineTool({
        name: `${prefix}search`,
        description:
          "Search memory lines. Every space-separated term must occur in the line.",
        input: s.object({
          q: s.string({ min: 1 }),
          limit: s.integer({ min: 1, max: 100 }).optional(),
          ...where,
        }),
        effect: "read",
        idempotent: true,
        observe: (input, r) => {
          if (!r.ok) return undefined;
          const hits = r.value as { key?: unknown }[];
          return {
            ...inSpace(input),
            hits: hits.length,
            keys: [
              ...new Set(
                hits.flatMap((h) => (typeof h.key === "string" ? [h.key] : [])),
              ),
            ],
          };
        },
        run: async (input) => {
          const access = pick(input.space);
          if (!isAccess(access)) return access;
          await thereIn(access);
          const limit = input.limit ?? memoryDefaults.tools.searchLimit;
          return access.search
            ? ok(await access.search(input.q, limit))
            : fail("unavailable", "these notes cannot be searched");
        },
      }),
    );
  }
  return tools;
}

/**
 * The notes there are before a call does anything, where the session does not
 * know the space yet. It does from here on, also when the call fails.
 */
const thereIn = async ({ given }: Access) =>
  given ? given.log.there(given.space) : null;

const versionOf = (r: ToolResult) =>
  (r.ok ? (r.value as { version?: number | null }).version : null) ?? 0;

/** Lines with every term of `q`, ignoring case, in key order. */
function scan(files: ReadonlyMap<string, string>, q: string, limit: number) {
  const terms = q.toLowerCase().split(/\s+/u).filter(Boolean);
  const hits: { key: string; line: number; text: string }[] = [];
  for (const [key, text] of [...files].sort(([a], [b]) => a.localeCompare(b)))
    text.split("\n").forEach((line, i) => {
      const low = line.toLowerCase();
      if (terms.length > 0 && terms.every((t) => low.includes(t)))
        hits.push({ key, line: i, text: line });
    });
  return hits.slice(0, limit);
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
 *
 * With `spaces`, a call may name one of them; without a name it is on
 * `space`. The index has each under a source of its own, `<source>:<name>`.
 */
export function memoryTools(
  space: MemorySpace,
  options: {
    prefix?: string;
    index?: SearchIndex;
    source?: string;
    spaces?: MemorySpaces;
  } = {},
): MemoryTool[] {
  const { index, spaces } = options;
  const source = options.source ?? memoryDefaults.memoryCorpus.source;
  const main = liveAccess(space, index, source);
  const named = new Map<string, { space: MemorySpace; access: Access }>();
  return build(
    (name) => {
      if (name === undefined || !spaces) return main;
      const at = spaces.get(name);
      if (!at) {
        const names = spaces.names();
        return fail(
          "not_found",
          `no space ${name}; ${names.length ? `there are: ${names.join(", ")}` : "there is none now"}. Without a space, it is your own notes`,
          { details: { reason: "no_space" } },
        );
      }
      const had = named.get(name);
      if (had?.space === at.space) return had.access;
      const access: Access = {
        search: async (q, limit) =>
          scan((await at.space.load()).snapshot, q, limit),
        ...liveAccess(at.space, index, `${source}:${name}`),
        given: { log: spaces.given, space: name },
      };
      named.set(name, { space: at.space, access });
      return access;
    },
    options.prefix ?? memoryDefaults.tools.prefix,
    { search: main.search !== undefined, spaces: spaces !== undefined },
  );
}

/** A live space's documents: every write goes through `space.apply`. */
function liveAccess(
  space: MemorySpace,
  index: SearchIndex | undefined,
  source: string,
): Access {
  const layout = space.policy.layout;
  const corpus = index ? memoryCorpus(space, { source }) : null;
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
  return {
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
      if (r.reason === "guard") {
        const why = r.violations.map(violationText).join("; ");
        // A person's line is theirs to change: trying later does not help.
        return r.violations.some((v) => v.kind === "owner_lines")
          ? fail("denied", `the change was refused: ${why}`, {
              details: { reason: "owner_lines", violations: r.violations },
            })
          : fail("held", `the change was held by the memory guard: ${why}`, {
              details: { violations: r.violations },
            });
      }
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
  };
}

/** Tools over a job's staged copy: changes stay in `stage.files` until `stage.finish`. */
export function stageTools(
  stage: Stage,
  options: { layout?: Layout; prefix?: string } = {},
): MemoryTool[] {
  const layout = options.layout ?? defaultLayout;
  const access: Access = {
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
    search: async (q, limit) => scan(stage.files, q, limit),
  };
  return build(() => access, options.prefix ?? memoryDefaults.tools.prefix, {
    search: true,
    spaces: false,
  });
}
