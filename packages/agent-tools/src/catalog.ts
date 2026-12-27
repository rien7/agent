/**
 * A catalog for many tools: a few are always loaded, the rest are found when
 * needed through three tools, so a session does not carry every schema:
 * - `tools_search({ query? })`: ranked names, titles and first sentences,
 *   with the full schemas of the best few within a character budget (a
 *   schema that does not fit is left out, never cut);
 * - `tool_describe({ name })`: one tool's full schema;
 * - `tool_call({ name, input })`: run it, through the same validation,
 *   policies and reporting as a direct call.
 *
 * Ranking is by words (name, title, description; CJK by characters); hosts
 * may bring their own.
 */

import { toolDefaults } from "./defaults.ts";
import { fail, ok } from "./result.ts";
import { s } from "./schema.ts";
import { defineTool, type Tool } from "./tool.ts";

export interface CatalogOptions<S> {
  always?: readonly Tool<S>[];
  discover: readonly Tool<S>[];
  /** Characters of full schemas a search returns. Default: toolDefaults.catalog.schemaBudget. */
  schemaBudget?: number;
  /** Most hits. Default: toolDefaults.catalog.hits. Schemas for at most `schemas` of them (default: toolDefaults.catalog.schemas). */
  hits?: number;
  schemas?: number;
  /** Higher is better; 0 leaves the tool out. */
  rank?: (tool: Tool<S>, query: string) => number;
  /** Prefix of the catalog's tool names. Default: toolDefaults.catalog.prefix (none). */
  prefix?: string;
}

export interface Catalog<S> {
  /** What a session gets: the always-loaded tools and the three catalog tools. */
  tools(): Tool<S>[];
  /** Replace the discoverable tools (a scope was granted, a domain changed). */
  setDiscoverable(tools: readonly Tool<S>[]): void;
  find(name: string): Tool<S> | undefined;
}

const firstSentence = (text: string) => {
  const t = text.trim().split("\n")[0] ?? "";
  const m = /^(.+?[.。!?！？])(\s|$)/u.exec(t);
  return (m?.[1] ?? t).slice(0, 200);
};

const CJK = /[\u3400-\u9fff\uf900-\ufaff]/u;

/** Words in name, title and description; a CJK term counts its characters. */
export function lexicalRank<S>(tool: Tool<S>, query: string): number {
  const hay =
    `${tool.name} ${tool.name.replaceAll("_", " ")} ${tool.title ?? ""} ${tool.description}`.toLowerCase();
  const name = tool.name.toLowerCase();
  const q = query.trim().toLowerCase();
  if (q === "") return 1;
  if (q === name) return 1000;
  let score = 0;
  for (const term of q.split(/\s+/u)) {
    if (hay.includes(term)) score += name.includes(term) ? 3 : 2;
    else if (CJK.test(term) && term.length > 1) {
      const chars = [...term];
      const hit = chars.filter((c) => hay.includes(c)).length;
      if (hit === chars.length) score += 1.5;
      else if (hit * 2 >= chars.length) score += 1;
    }
  }
  return score;
}

export function toolCatalog<S>(options: CatalogOptions<S>): Catalog<S> {
  const prefix = options.prefix ?? toolDefaults.catalog.prefix;
  const always = [...(options.always ?? [])];
  let discover = [...options.discover];
  const budget = options.schemaBudget ?? toolDefaults.catalog.schemaBudget;
  const rank = options.rank ?? lexicalRank;
  const all = () => [...always, ...discover];
  const find = (name: string) => all().find((t) => t.name === name);
  const schemaOf = (t: Tool<S>) => t.input.json();
  const entry = (t: Tool<S>) => ({
    name: t.name,
    ...(t.title ? { title: t.title } : {}),
    effect: t.effect,
    summary: firstSentence(t.description),
  });

  const search = defineTool({
    name: `${prefix}tools_search`,
    description:
      "Find tools that are not loaded. Without a query, lists them all. The best matches come with their full input schema; call one with the call tool.",
    input: s.object({ query: s.string().optional() }),
    effect: "read",
    idempotent: true,
    observe: (_input, r) => {
      if (!r.ok) return undefined;
      const v = r.value as { tools: { name: string }[]; schemas: object };
      return {
        hits: v.tools.length,
        names: v.tools.map((t) => t.name),
        schemas: Object.keys(v.schemas),
      };
    },
    run: ({ query }) => {
      const scored = discover
        .map((t) => ({ t, score: rank(t, query ?? "") }))
        .filter((x) => x.score > 0)
        .sort((a, b) => b.score - a.score || a.t.name.localeCompare(b.t.name))
        .slice(0, options.hits ?? toolDefaults.catalog.hits);
      const tools = scored.map((x) => entry(x.t));
      const schemas: Record<string, unknown> = {};
      // Schemas take what the list leaves under the call's own limit.
      const room = Math.min(
        budget,
        toolDefaults.tool.maxChars - JSON.stringify(tools).length - 64,
      );
      let used = 0;
      for (const { t } of scored.slice(
        0,
        options.schemas ?? toolDefaults.catalog.schemas,
      )) {
        const j = JSON.stringify(schemaOf(t));
        if (used + j.length > room) continue;
        used += j.length;
        schemas[t.name] = schemaOf(t);
      }
      return ok({ tools, schemas });
    },
  });

  const describe = defineTool({
    name: `${prefix}tool_describe`,
    description: "One tool's description and full input schema.",
    input: s.object({ name: s.string({ min: 1 }) }),
    effect: "read",
    idempotent: true,
    observe: (input: { name?: unknown }, r) => ({
      name: String(input.name ?? ""),
      found: r.ok,
    }),
    run: ({ name }) => {
      const t = find(name);
      if (!t) return fail("not_found", `no tool ${name}; search for it`);
      return ok({
        ...entry(t),
        description: t.description,
        inputSchema: schemaOf(t),
      });
    },
  });

  const call = defineTool({
    name: `${prefix}tool_call`,
    description:
      "Run a tool found with search, with its input as an object matching its schema.",
    input: s.object({
      name: s.string({ min: 1 }),
      input: s.unknown().optional(),
    }),
    effect: "write",
    dispatches: true,
    observe: (input: { name?: unknown }) => ({
      name: String(input.name ?? ""),
      found: discover.some((x) => x.name === input.name),
    }),
    run: async ({ name, input }, ctx) => {
      const t = discover.find((x) => x.name === name);
      if (!t)
        return fail("not_found", `no discoverable tool ${name}; search for it`);
      return ctx.invoke(t, input ?? {});
    },
  }) as Tool<S>;

  return {
    tools: () => [...always, search as Tool<S>, describe as Tool<S>, call],
    setDiscoverable: (tools) => {
      discover = [...tools];
    },
    find,
  };
}
