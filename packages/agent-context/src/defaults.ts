/** Every default of @rien7/agent/context, in one place (docs/defaults.md lists them). */
export const contextDefaults = {
  /** `createContext` (`ContextOptions`). */
  context: {
    /** Between the context and the user's text. */
    separator: "\n\n",
    /** Turn records kept per conversation (to replay a resend); at least 1. */
    keepTurns: 20,
    /** The trace is stored at most this long (ms) after it changed; at once when a turn ends. */
    traceMs: 1_000,
    /** How `opening` blocks reach a new session: with the stable ones, or in front of its first message. */
    openingBlocks: "opening",
  },
  /** `deriveContextBudget` / `windowOf`. */
  budget: {
    /** Context window in tokens when the runtime reports none and the surface declares none. */
    window: 128_000,
  },
  /** `deriveContextBudget` shares (`ContextOptions.shares`). */
  shares: {
    /** Opening (stable) context, of the window. */
    stable: 0.1,
    /** One turn's turn + once blocks, of the window. */
    turnCap: 0.012,
    /** All turn + once blocks of one session, of the window; when spent the session is recycled. */
    turnTotal: 0.12,
    /** Accumulated stable drift that calls for a recycle, of `turnCap`. */
    drift: 0.5,
  },
  /** `decide` (`LifecyclePolicy`, `ContextOptions.policy`). */
  policy: {
    /** Completed compactions after which the session is recycled. */
    compactions: 3,
    /** Idle this long with a large context: recycle instead of recomputing the cache. */
    coldIdleMs: 60 * 60_000,
    /** The same, when the runtime reports a five-minute cache. */
    coldIdleShortCacheMs: 12 * 60_000,
    /** "Large": context tokens at least this share of the window. */
    coldShare: 0.5,
    /** At an idle point past this share of the window, ask for a compaction, or recycle where the runtime cannot compact. */
    compactShare: 0.6,
    /** After a recycle failed, hold further recycles back this long. */
    retryMs: 6 * 60 * 60_000,
  },
  /** Token estimates (`TokenRates`, `ContextOptions.rates`). */
  rates: {
    /** Tokens per CJK ideograph, kana or hangul character. */
    cjk: 1,
    /** Tokens per other non-space character. */
    other: 0.3,
    /** Tokens per whitespace run. */
    space: 0.1,
  },
  /** `contextTools` budgets (`ToolBudgets`, `ContextOptions.toolBudgets`). */
  toolBudgets: {
    /** Tokens of a resolved card's text (also `engine.resolve` without `budget`). */
    card: 2000,
    /** Tokens per message in search hits. */
    snippet: 80,
    /** Tokens per message read around a hit. */
    message: 300,
    /** Most hits a search may ask for. */
    hits: 30,
    /** Most messages each side of one read. */
    around: 10,
  },
  /** `contextTools` and the arguments of the tools it builds. */
  tools: {
    /** Prefix of the tool names. */
    prefix: "context_",
    /** Search tool: hits when `limit` is omitted (capped at `toolBudgets.hits`). */
    search: { limit: 10 },
    /** Read tool: messages each side when `before`/`after` are omitted (capped at `toolBudgets.around`). */
    read: { before: 3, after: 3 },
  },
  /** `Recall`. */
  recall: {
    /** The index source of conversations. */
    source: "conversation",
  },
  /** `conversationCorpus` options. */
  conversationCorpus: {
    /** The index source the corpus writes. */
    source: "conversation",
  },
  /** `conversationResolver` options. */
  conversationResolver: {
    /** The resolver id. */
    id: "conversation",
  },
  /** `traceSource` (`TraceSourceOptions`). */
  traceSource: {
    /** Source id and block id prefix. */
    id: "trace",
    /** A todo list older than this is not shown. */
    planMaxAgeMs: 2 * 60 * 60_000,
    /** Actions shown after a cold recycle. */
    actions: 15,
    /** Actions shown after a warm recycle. */
    warmActions: 30,
    /** Last notes shown when warm. */
    notes: 2,
    /** Tokens per note. */
    noteTokens: 400,
    /** Before the list of what a turn already did, in the session it goes on in (`turnText`). */
    turnBefore:
      "A message was being worked on when the context ran out, and it goes on here. These calls were made for it already (✓ done; ! failed, perhaps after taking effect in part; ? not seen to end, so it may have taken effect):",
    /** After that list. */
    turnAfter:
      "When that message comes again, go on from there. Do not repeat these; where one is marked ! or ?, check first what it did.",
  },
  /** `Block` fields. */
  block: {
    /** Packing order when over budget: higher is kept at full level first. */
    priority: 0,
  },
  /** `Surface` fields. */
  surface: {
    /** How a running session takes a changed tool list, when unknown. */
    toolChanges: "none",
  },
} as const;
