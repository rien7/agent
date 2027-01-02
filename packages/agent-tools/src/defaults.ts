/** Every default of @rien7/agent/tools, in one place (docs/defaults.md lists them). */
export const toolDefaults = {
  /** `Tool` (`defineTool`, run by `invoke`). */
  tool: {
    /** Most characters of text the model reads; a longer result is cut, and kept whole where the host says (`DEFAULT_MAX_CHARS`, `CallOptions.spill`). */
    maxChars: 24_000,
    /** A call taking longer fails `timeout`; under the shortest common MCP client timeout, 60 s (`DEFAULT_TIMEOUT_MS`). */
    timeoutMs: 45_000,
  },
  /** `toolCatalog` (`CatalogOptions`). */
  catalog: {
    /** Characters of full schemas a search returns; with the hits' lines it stays under `tool.maxChars`. */
    schemaBudget: 16_000,
    /** Most hits of a search. */
    hits: 25,
    /** Hits that come with their full schema. */
    schemas: 3,
    /** Characters of what opening a domain returns; the schemas that do not fit are left out, never cut. */
    domainBudget: 20_000,
    /** Prefix of the catalog's tool names. */
    prefix: "",
  },
  /** `holdWidening`. */
  holdWidening: {
    /** Why a call that widens what the agent may do is held. */
    reason: "it widens what the agent may do, so a person decides each time",
  },
  /** `summary`. */
  summary: {
    /** Most characters of the one line. */
    max: 120,
  },
  /** `errorShape`. */
  errorShape: {
    /** Most characters of the shape. */
    max: 160,
  },
  /** `fail` and `ToolFailure`: `retry` by error code when the caller gives none. */
  fail: {
    retry: {
      invalid_input: "fix_input",
      not_found: "fix_input",
      denied: "never",
      held: "later",
      conflict: "fix_input",
      unavailable: "later",
      timeout: "later",
      cancelled: "never",
      too_large: "fix_input",
      internal: "never",
    },
  },
} as const;
