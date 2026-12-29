/**
 * References and recall: resolvers registered by ref kind, and the tools
 * that let the model fetch what its context only points at.
 *
 * - `context_resolve`: a reference (full, or short with an alias) to its
 *   card, paged within a budget.
 * - `context_search`: earlier messages, by words, in this conversation or
 *   every conversation, over `@rien7/agent/index`; also what compaction or
 *   a new session left out of the context.
 * - `context_read`: the messages around one.
 *
 * The engine builds these when it has resolvers or recall; their presence is
 * what makes lowered blocks retrievable. They are `@rien7/agent/tools`
 * definitions with scope `{ conversation }`; bind them with
 * a runtime adapter (`toHostTools` in `@rien7/agent/oar`). Tool text describes mechanisms only.
 */

import type { SearchIndex } from "@rien7/agent-index";
import { terms } from "@rien7/agent-index";
import {
  defineTool,
  fail,
  ok,
  s,
  type Tool,
  type ToolContext,
} from "@rien7/agent-tools";
import {
  type Card,
  pageText,
  type Resolver,
  type ResolveScope,
} from "./core/card.ts";
import { type Aliases, parseRef, type Ref, shorten } from "./core/refs.ts";
import { estimateTokens } from "./core/tokens.ts";
import { contextDefaults } from "./defaults.ts";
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
  /** The index source of conversations. Default: contextDefaults.recall.source. */
  source?: string;
}

export interface ToolBudgets {
  /** Tokens of a resolved card's text. Default: contextDefaults.toolBudgets.card. */
  card: number;
  /** Tokens per message in search hits. Default: contextDefaults.toolBudgets.snippet. */
  snippet: number;
  /** Tokens per message read around a hit. Default: contextDefaults.toolBudgets.message. */
  message: number;
  /** Most hits. Default: contextDefaults.toolBudgets.hits. */
  hits: number;
  /** Most messages each side of one read. Default: contextDefaults.toolBudgets.around. */
  around: number;
}

export const defaultToolBudgets: ToolBudgets = contextDefaults.toolBudgets;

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

/** Who is asking: the binding supplies the conversation per call. */
export interface ContextScope {
  conversation: string;
}

export type ContextTool = Tool<ContextScope>;

const text = (what: string) => s.string({ min: 1 }).describe(what);

export function contextTools(input: {
  registry: Registry | null;
  recall: Recall | null;
  budgets?: Partial<ToolBudgets>;
  prefix?: string;
}): ContextTool[] {
  const b = { ...defaultToolBudgets, ...input.budgets };
  const prefix = input.prefix ?? contextDefaults.tools.prefix;
  const tools: ContextTool[] = [];
  const { registry, recall } = input;

  if (registry)
    tools.push(
      defineTool({
        name: `${prefix}resolve`,
        description:
          "Fetch the record a reference points at (a `ref` attribute in the context, or a link target in a note or message). Long records come in pages: pass `more` back as `cursor`.",
        input: s.object({
          ref: text("A full or short reference."),
          cursor: s.string().optional(),
        }),
        effect: "read",
        idempotent: true,
        observe: (input: { ref?: unknown; cursor?: unknown }, r) => ({
          ref: String(input.ref ?? "").trim(),
          found: r.ok,
          ...(typeof input.cursor === "string" && input.cursor.trim()
            ? { paged: true }
            : {}),
          ...(r.ok
            ? {}
            : {
                reason: String(
                  (r.error.details as { reason?: unknown } | undefined)
                    ?.reason ?? r.error.code,
                ),
              }),
        }),
        run: async (args, ctx: ToolContext<ContextScope>) => {
          const cursor = args.cursor?.trim();
          const r = await registry.resolve(args.ref, {
            scope: { conversation: ctx.scope.conversation },
            budget: b.card,
            ...(cursor ? { cursor } : {}),
          });
          if (r.ok) return ok(r.card);
          if (r.error === "ambiguous")
            return fail(
              "conflict",
              "the short reference matches several records",
              {
                retry: "fix_input",
                details: { reason: r.error, candidates: r.candidates },
              },
            );
          if (r.error === "not_found")
            return fail("not_found", "no record has this reference", {
              details: { reason: r.error },
            });
          return fail(
            "invalid_input",
            r.error === "not_a_ref"
              ? "not a reference"
              : "no resolver owns this reference's kind",
            { details: { reason: r.error } },
          );
        },
      }),
    );

  if (recall) {
    const source = recall.source ?? contextDefaults.recall.source;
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
    tools.push(
      defineTool({
        name: `${prefix}search`,
        description:
          "Search earlier messages by words, including those no longer in the context. Every word must occur. `scope` is this conversation (default) or all conversations; `since`/`until` bound the time (ISO). Hits give a ref and the matching part; read around one with the read tool.",
        input: s.object({
          query: text("Words that must all occur."),
          scope: s.enum(["conversation", "all"]).optional(),
          since: s.string().optional(),
          until: s.string().optional(),
          sort: s.enum(["relevance", "time"]).optional(),
          limit: s.integer({ min: 1, max: b.hits }).optional(),
        }),
        effect: "read",
        idempotent: true,
        observe: (input: { scope?: unknown }, r) => {
          if (!r.ok) return undefined;
          const hits = r.value as { ref: string | null }[];
          return {
            hits: hits.length,
            scope: input.scope === "all" ? "all" : "conversation",
            refs: hits.flatMap((h) => (h.ref ? [h.ref] : [])),
          };
        },
        run: async (args, ctx: ToolContext<ContextScope>) => {
          const query = args.query.trim();
          if (!query)
            return fail("invalid_input", "query is blank", {
              issues: [{ path: "query", message: "blank" }],
            });
          const all = args.scope === "all";
          const since = args.since?.trim();
          const until = args.until?.trim();
          const hits = await recall.index.search({
            text: query,
            sources: [source],
            ...(all ? {} : { keys: [ctx.scope.conversation] }),
            ...(since ? { since } : {}),
            ...(until ? { until } : {}),
            sort: args.sort === "time" ? "time" : "relevance",
            limit:
              args.limit ??
              Math.min(contextDefaults.tools.search.limit, b.hits),
          });
          return ok(
            hits.map((h) => ({
              ref: typeof h.attrs?.ref === "string" ? h.attrs.ref : null,
              ...(all ? { conversation: h.key } : {}),
              from: h.attrs?.from ?? null,
              at: h.at ?? null,
              text: snippet(h.text, query, b.snippet),
            })),
          );
        },
      }),
      defineTool({
        name: `${prefix}read`,
        description: `Read the messages around one, by its ref: \`before\` and \`after\` messages on each side (default ${contextDefaults.tools.read.before}).`,
        input: s.object({
          ref: text("A message ref."),
          before: s.integer({ min: 0, max: b.around }).optional(),
          after: s.integer({ min: 0, max: b.around }).optional(),
        }),
        effect: "read",
        idempotent: true,
        observe: (input: { ref?: unknown }, r) => ({
          ref: String(input.ref ?? "").trim(),
          found: r.ok,
          ...(r.ok
            ? {
                messages: (r.value as { messages: unknown[] }).messages.length,
              }
            : {}),
        }),
        run: async (args) => {
          const m = await recall.archive.get(args.ref.trim());
          if (!m)
            return fail(
              "not_found",
              registry?.owns(args.ref.trim())
                ? `this is not a message: ${prefix}resolve fetches it`
                : "no message has this ref",
            );
          const around = await messagesAround(
            recall.archive,
            m.conversation,
            m.id,
            args.before ??
              Math.min(contextDefaults.tools.read.before, b.around),
            args.after ?? Math.min(contextDefaults.tools.read.after, b.around),
          );
          return ok({
            conversation: m.conversation,
            messages: around.map((x) => line(x, b.message)),
          });
        },
      }),
    );
  }
  return tools;
}

export type { Card, Resolver, ResolveScope };
