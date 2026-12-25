/**
 * References and recall: resolvers registered by ref kind, and the tools
 * that let the model fetch what its context only points at.
 *
 * - `context_resolve`: a reference (full, or short with an alias) to its
 *   card, paged within a budget.
 * - `context_search`: earlier messages, by words, in this conversation or
 *   every conversation, over `@rien7/agent-index`; also what compaction or
 *   a new session left out of the context.
 * - `context_read`: the messages around one.
 *
 * The engine builds these when it has resolvers or recall; their presence is
 * what makes lowered blocks retrievable. Tool text describes mechanisms only.
 */

import type { SearchIndex } from "@rien7/agent-index";
import { terms } from "@rien7/agent-index";
import {
  type Card,
  pageText,
  type Resolver,
  type ResolveScope,
} from "./core/card.ts";
import { type Aliases, parseRef, type Ref, shorten } from "./core/refs.ts";
import { estimateTokens } from "./core/tokens.ts";
import {
  type ConversationArchive,
  type ConversationMessage,
  messagesAround,
} from "./sources/conversation.ts";

export type Resolved =
  | { ok: true; card: Card }
  | { ok: false; error: "not_a_ref" | "unknown_kind" | "not_found" }
  | { ok: false; error: "ambiguous"; candidates: string[] };

export interface Registry {
  /** Some resolver owns this reference's kind (full or short). */
  owns(ref: string): boolean;
  /** The short form of a full reference, when its kind has an alias and a resolver that finds short refs. */
  short(ref: string): string;
  resolve(
    ref: string,
    options: { scope: ResolveScope; budget: number; cursor?: string },
  ): Promise<Resolved>;
}

export function resolverRegistry(
  resolvers: readonly Resolver[],
  aliases: Aliases = {},
): Registry {
  const byKind = new Map<string, Resolver>();
  for (const r of resolvers)
    for (const k of r.kinds) {
      if (byKind.has(k)) throw new Error(`two resolvers own ${k}`);
      byKind.set(k, r);
    }
  const parse = (text: string): Ref | null => parseRef(text, aliases);
  return {
    owns: (text) => {
      const ref = parse(text);
      return ref !== null && byKind.has(ref.kind);
    },
    short: (text) => {
      const ref = parse(text);
      if (!ref || ref.form !== "full" || !byKind.get(ref.kind)?.find)
        return text;
      return shorten(ref, aliases).text;
    },
    async resolve(text, options) {
      const ref = parse(text.trim());
      if (!ref) return { ok: false, error: "not_a_ref" };
      const resolver = byKind.get(ref.kind);
      if (!resolver) return { ok: false, error: "unknown_kind" };
      let full: Ref & { form: "full" };
      if (ref.form === "full") full = ref;
      else {
        if (!resolver.find) return { ok: false, error: "not_found" };
        const ids = await resolver.find(ref.kind, ref.suffix, options.scope);
        if (ids.length === 0) return { ok: false, error: "not_found" };
        if (ids.length > 1)
          return {
            ok: false,
            error: "ambiguous",
            candidates: ids.map((id) => `${ref.kind}/${id}`),
          };
        const id = ids[0] as string;
        full = { form: "full", kind: ref.kind, id, text: `${ref.kind}/${id}` };
      }
      const card = await resolver.resolve(full, {
        scope: options.scope,
        budget: options.budget,
        ...(options.cursor === undefined ? {} : { cursor: options.cursor }),
      });
      return card ? { ok: true, card } : { ok: false, error: "not_found" };
    },
  };
}

export interface Recall {
  index: SearchIndex;
  archive: ConversationArchive;
  /** The index source of conversations; default "conversation". */
  source?: string;
}

/** A tool in the shape this repo's packages export (see `hostTools` in `/oar`). */
export interface ContextTool {
  name: string;
  description: string;
  inputSchema: Record<string, unknown>;
  call(
    args: Record<string, unknown>,
    context: { conversation: string },
  ): Promise<
    | { ok: true; value: unknown }
    | { ok: false; error: string; detail?: unknown }
  >;
}

export interface ToolBudgets {
  /** Tokens of a resolved card's text; default 2000. */
  card: number;
  /** Tokens per message in search hits; default 80. */
  snippet: number;
  /** Tokens per message read around a hit; default 300. */
  message: number;
  /** Most hits; default 30. */
  hits: number;
  /** Most messages each side of one read; default 10. */
  around: number;
}

export const defaultToolBudgets: ToolBudgets = {
  card: 2000,
  snippet: 80,
  message: 300,
  hits: 30,
  around: 10,
};

const int = (v: unknown, d: number, max: number) =>
  typeof v === "number" && Number.isInteger(v) && v >= 0 ? Math.min(v, max) : d;
const str = (v: unknown) =>
  typeof v === "string" && v.trim() !== "" ? v.trim() : undefined;

/** The part of a text around its first matching term, within `budget` tokens. */
export function snippet(text: string, query: string, budget: number): string {
  if (estimateTokens(text) <= budget) return text;
  const lower = text.toLowerCase();
  const at = terms(query)
    .map((t) => lower.indexOf(t))
    .filter((i) => i >= 0)
    .sort((a, b) => a - b)[0];
  const start = Math.max(0, (at ?? 0) - 12);
  let end = text.length;
  while (end - start > 1 && estimateTokens(text.slice(start, end)) > budget)
    end = start + Math.floor((end - start) * 0.8);
  return `${start > 0 ? "…" : ""}${text.slice(start, end)}${end < text.length ? "…" : ""}`;
}

export function contextTools(input: {
  registry: Registry | null;
  recall: Recall | null;
  budgets?: Partial<ToolBudgets>;
  prefix?: string;
}): ContextTool[] {
  const b = { ...defaultToolBudgets, ...input.budgets };
  const prefix = input.prefix ?? "context_";
  const tools: ContextTool[] = [];
  const { registry, recall } = input;

  if (registry)
    tools.push({
      name: `${prefix}resolve`,
      description:
        "Fetch the record a reference points at (a `ref` attribute in the context, or a link target in a note or message). Long records come in pages: pass `more` back as `cursor`.",
      inputSchema: {
        type: "object",
        properties: {
          ref: { type: "string", description: "A full or short reference." },
          cursor: { type: "string" },
        },
        required: ["ref"],
        additionalProperties: false,
      },
      async call(args, ctx) {
        const ref = str(args.ref);
        if (!ref) return { ok: false, error: "ref_required" };
        const cursor = str(args.cursor);
        const r = await registry.resolve(ref, {
          scope: { conversation: ctx.conversation },
          budget: b.card,
          ...(cursor ? { cursor } : {}),
        });
        if (r.ok) return { ok: true, value: r.card };
        return r.error === "ambiguous"
          ? { ok: false, error: r.error, detail: { candidates: r.candidates } }
          : { ok: false, error: r.error };
      },
    });

  if (recall) {
    const source = recall.source ?? "conversation";
    const line = (m: ConversationMessage, budget: number) => {
      const page = pageText(m.text, budget);
      return {
        ref: m.ref,
        from: m.from,
        at: m.at,
        text: page.text,
        ...(page.more === undefined ? {} : { cut: true }),
      };
    };
    tools.push({
      name: `${prefix}search`,
      description:
        "Search earlier messages by words, including those no longer in the context. Every word must occur. `scope` is this conversation (default) or all conversations; `since`/`until` bound the time (ISO). Hits give a ref and the matching part; read around one with the read tool.",
      inputSchema: {
        type: "object",
        properties: {
          query: { type: "string" },
          scope: { type: "string", enum: ["conversation", "all"] },
          since: { type: "string" },
          until: { type: "string" },
          sort: { type: "string", enum: ["relevance", "time"] },
          limit: { type: "integer", minimum: 1, maximum: b.hits },
        },
        required: ["query"],
        additionalProperties: false,
      },
      async call(args, ctx) {
        const query = str(args.query);
        if (!query) return { ok: false, error: "query_required" };
        const all = args.scope === "all";
        const since = str(args.since);
        const until = str(args.until);
        const hits = await recall.index.search({
          text: query,
          sources: [source],
          ...(all ? {} : { keys: [ctx.conversation] }),
          ...(since ? { since } : {}),
          ...(until ? { until } : {}),
          sort: args.sort === "time" ? "time" : "relevance",
          limit: Math.max(1, int(args.limit, 10, b.hits)),
        });
        return {
          ok: true,
          value: hits.map((h) => ({
            ref: typeof h.attrs?.ref === "string" ? h.attrs.ref : null,
            ...(all ? { conversation: h.key } : {}),
            from: h.attrs?.from ?? null,
            at: h.at ?? null,
            text: snippet(h.text, query, b.snippet),
          })),
        };
      },
    });
    tools.push({
      name: `${prefix}read`,
      description:
        "Read the messages around one, by its ref: `before` and `after` messages on each side (default 3).",
      inputSchema: {
        type: "object",
        properties: {
          ref: { type: "string" },
          before: { type: "integer", minimum: 0, maximum: b.around },
          after: { type: "integer", minimum: 0, maximum: b.around },
        },
        required: ["ref"],
        additionalProperties: false,
      },
      async call(args) {
        const ref = str(args.ref);
        if (!ref) return { ok: false, error: "ref_required" };
        const m = await recall.archive.get(ref);
        if (!m) return { ok: false, error: "not_found" };
        const around = await messagesAround(
          recall.archive,
          m.conversation,
          m.id,
          int(args.before, 3, b.around),
          int(args.after, 3, b.around),
        );
        return {
          ok: true,
          value: {
            conversation: m.conversation,
            messages: around.map((x) => line(x, b.message)),
          },
        };
      },
    });
  }
  return tools;
}

export type { Card, Resolver, ResolveScope };
