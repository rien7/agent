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
 * With `domains` (tools that belong together: a server's, a plugin's) there
 * is a fourth, `domain_open({ name })`: all of a domain's tools at once, with
 * their schemas as far as they fit, and how to use them (`instructions`).
 * Which domains there are is for the host
 * to say where the model always sees it (`domains()`). A domain groups what
 * is shown and nothing else: every tool is called, allowed and held by itself.
 *
 * Ranking is by words (name, title, description; CJK by characters); hosts
 * may bring their own.
 */

import { toolDefaults } from "./defaults.ts";
import { fail, ok } from "./result.ts";
import { type JsonSchema, s } from "./schema.ts";
import { defineTool, type Effect, type Tool } from "./tool.ts";

/** Tools that belong together. Names are unique among a catalog's domains. */
export interface ToolDomain<S> {
  name: string;
  /** What it is for. */
  about?: string;
  /**
   * How to use its tools: given when it is opened, and not before. Cut where
   * it is more than half of `domainBudget`. Without `about`, its first
   * sentence is on the list.
   */
  instructions?: string;
  tools: readonly Tool<S>[];
}

/** A domain as it is listed. */
export interface ToolDomainInfo {
  name: string;
  /** The first sentence of `ToolDomain.about`, else of its `instructions`. */
  about?: string;
  /** How many tools it has. */
  tools: number;
}

export interface CatalogOptions<S> {
  always?: readonly Tool<S>[];
  /** Tools of no domain: found by search alone. */
  discover?: readonly Tool<S>[];
  /** Tools that belong together. Given, also empty: the session gets `domain_open`. */
  domains?: readonly ToolDomain<S>[];
  /** Characters of what `domain_open` returns. Default: toolDefaults.catalog.domainBudget. */
  domainBudget?: number;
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
  /** What a session gets: the always-loaded tools and the catalog's own. */
  tools(): Tool<S>[];
  /** Replace the discoverable tools of no domain (a scope was granted). */
  setDiscoverable(tools: readonly Tool<S>[]): void;
  /** Replace the domains (one came, went or changed). Only with `domains` in the options. */
  setDomains(domains: readonly ToolDomain<S>[]): void;
  /** The domains that have tools, in the order given. */
  domains(): ToolDomainInfo[];
  find(name: string): Tool<S> | undefined;
}

interface OpenedDomain {
  domain: string;
  about?: string;
  instructions?: string;
  tools: {
    name: string;
    title?: string;
    effect?: Effect;
    summary?: string;
    description?: string;
    inputSchema?: JsonSchema;
  }[];
  /** Tools of it not listed for want of room: search finds them. */
  more?: number;
}

const distinct = <S>(domains: readonly ToolDomain<S>[]) => {
  const names = new Set<string>();
  for (const d of domains) {
    if (names.has(d.name)) throw new Error(`two domains are named ${d.name}`);
    names.add(d.name);
  }
  return [...domains];
};

const firstSentence = (text: string) => {
  const t = text.trim().split("\n")[0] ?? "";
  const m = /^(.+?[.。!?！？])(\s|$)/u.exec(t);
  return (m?.[1] ?? t).slice(0, 200);
};

const sizeOf = (x: unknown) => JSON.stringify(x).length + 1;

/** `text`, cut so that it takes at most `max` characters of a result. */
const within = (text: string, max: number) => {
  if (sizeOf(text) <= max) return text;
  let chars = [...text].slice(0, max);
  // What JSON escapes takes more than its own length.
  while (chars.length > 0) {
    const cut = `${chars.join("")}…`;
    const size = sizeOf(cut);
    if (size <= max) return cut;
    chars = chars.slice(
      0,
      Math.min(chars.length - 1, Math.floor((chars.length * max) / size)),
    );
  }
  return "";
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
  let loose = [...(options.discover ?? [])];
  let domains = distinct(options.domains ?? []);
  /** Every discoverable tool, with the domain it is of. */
  let domainOf = new Map<Tool<S>, string>();
  let discover: Tool<S>[] = [];
  const gather = () => {
    domainOf = new Map(
      domains.flatMap((d) => d.tools.map((t) => [t, d.name] as const)),
    );
    discover = [...loose, ...domains.flatMap((d) => d.tools)];
  };
  gather();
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
    ...(domainOf.has(t) ? { domain: domainOf.get(t) as string } : {}),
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

  const domainBudget =
    options.domainBudget ?? toolDefaults.catalog.domainBudget;
  const open = defineTool({
    name: `${prefix}domain_open`,
    description: `All the tools of one domain, with their input schemas and how to use them; run one with ${prefix}tool_call. A tool without inputSchema did not fit: ${prefix}tool_describe gives it.`,
    input: s.object({ name: s.string({ min: 1 }) }),
    effect: "read",
    idempotent: true,
    // What does not fit the budget is left out below, not refused here.
    maxChars: Math.max(domainBudget, toolDefaults.tool.maxChars),
    observe: (input: { name?: unknown }, r) => {
      const opened = r.ok ? (r.value as OpenedDomain) : null;
      return {
        name: String(input.name ?? ""),
        found: r.ok,
        ...(opened
          ? {
              tools: opened.tools.length + (opened.more ?? 0),
              schemas: opened.tools.filter((t) => t.inputSchema).length,
            }
          : {}),
      };
    },
    run: ({ name }) => {
      const d = domains.find((x) => x.name === name);
      if (!d || d.tools.length === 0) {
        const names = domains.filter((x) => x.tools.length).map((x) => x.name);
        return fail(
          "not_found",
          `no domain ${name}; ${names.length ? `there are: ${names.join(", ")}` : "there is none now"}`,
        );
      }
      return ok(opened(d));
    },
  });

  /**
   * What fits of a domain: its instructions, in at most half the room, then
   * every tool's name and first sentence before any schema, then the schemas
   * in order. Of one too large for that, names
   * alone, and then how many more there are.
   */
  function opened(d: ToolDomain<S>): OpenedDomain {
    const how = within(d.instructions?.trim() ?? "", domainBudget / 2);
    const out: OpenedDomain = {
      domain: d.name,
      ...(d.about ? { about: firstSentence(d.about) } : {}),
      ...(how ? { instructions: how } : {}),
      tools: [],
    };
    const size = sizeOf;
    // `more` and the commas are in the room left.
    let room = domainBudget - size(out) - 32;
    const names = d.tools.map((t) => ({ name: t.name }));
    const brief = d.tools.map((t) => {
      const { domain: _, ...e } = entry(t);
      return e;
    });
    const total = (list: readonly unknown[]) =>
      list.reduce<number>((n, x) => n + size(x), 0);
    const base: OpenedDomain["tools"] = total(brief) <= room ? brief : names;
    for (const e of base) {
      if (size(e) > room) {
        out.more = base.length - out.tools.length;
        return out;
      }
      room -= size(e);
      out.tools.push(e);
    }
    for (const [i, t] of d.tools.entries()) {
      const had = out.tools[i] as OpenedDomain["tools"][number];
      const { summary: _, ...e } = brief[i] as (typeof brief)[number];
      const full = {
        ...e,
        description: t.description,
        inputSchema: schemaOf(t),
      };
      const more = size(full) - size(had);
      if (more > room) continue;
      room -= more;
      out.tools[i] = full;
    }
    return out;
  }

  const call = defineTool({
    name: `${prefix}tool_call`,
    description:
      "Run a tool of the catalog, with its input as an object matching its schema.",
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
    tools: () => [
      ...always,
      ...(options.domains ? [open as Tool<S>] : []),
      search as Tool<S>,
      describe as Tool<S>,
      call,
    ],
    setDiscoverable: (tools) => {
      loose = [...tools];
      gather();
    },
    setDomains: (next) => {
      if (!options.domains)
        throw new Error("the catalog was made without domains");
      domains = distinct(next);
      gather();
    },
    domains: () =>
      domains
        .filter((d) => d.tools.length > 0)
        .map((d) => {
          const about = firstSentence(d.about || d.instructions || "");
          return {
            name: d.name,
            ...(about ? { about } : {}),
            tools: d.tools.length,
          };
        }),
    find,
  };
}
