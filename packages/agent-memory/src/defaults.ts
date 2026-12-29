/** Ref kind of a note (`memory:note/<key>`), shared by the source and the resolver. */
const noteRefKind = "memory:note";

/** Every default of @rien7/agent/memory, in one place (docs/defaults.md lists them). */
export const memoryDefaults = {
  /** `Layout` (`defaultLayout`). */
  layout: {
    /** The entry note every fresh session reads. */
    entry: "MEMORY.md",
    /** Directory of notes, with trailing slash. */
    notesDir: "notes/",
    /** Note file extension, with the dot. */
    extension: ".md",
  },
  /** `deriveBudget`. */
  budget: {
    /** Tokens memory may occupy at the start of a session; every size limit derives from it. */
    root: 4000,
    /** `BudgetShares` (`defaultShares`): shares of the root. */
    shares: {
      /** Share for the entry note (also the largest note health accepts). */
      entry: 0.6,
      /** Share for the catalog of notes. */
      catalog: 0.3,
      /** Share for health findings delivered as hints. */
      findings: 0.1,
    },
  },
  /** `GuardPolicy` (`defaultGuardPolicy`). */
  guard: {
    /** Share of content characters one write may remove. */
    massDeleteRatio: 0.3,
    /** Below this many content characters the ratio is not applied. */
    massDeleteMinChars: 400,
    /** File extensions the notes space holds, with the dot. */
    extensions: [".md"],
    /** Most files in the notes space. */
    maxFiles: 200,
    /** Most UTF-8 bytes per file. */
    maxFileBytes: 64 * 1024,
    /** A removed line this similar to an added line counts as edited, not deleted. */
    editedThreshold: 0.5,
  },
  /** `violationText`: a person's lines quoted in why a write was refused. */
  violation: {
    /** Most lines quoted. */
    shownLines: 3,
    /** Most characters of each. */
    shownChars: 80,
  },
  /** `HealthPolicy` (`defaultHealthPolicy`). */
  health: {
    /** A note neither changed nor confirmed for this many days is stale. */
    staleDays: 90,
    /** Lines at least this similar (and not identical) are near-duplicates. */
    duplicateThreshold: 0.85,
    /** Lines shorter than this (normalised characters) are not compared for near-duplicates. */
    duplicateMinChars: 6,
    /** Most duplicate findings. */
    maxDuplicates: 20,
  },
  /** `UpkeepPolicy` (`defaultUpkeepPolicy`). */
  upkeep: {
    /** Token budget for the evidence of one job. */
    evidenceTokens: 12_000,
    /** Lines checked per job. */
    verifyBatch: 40,
  },
  /** `SchedulePolicy` (`defaultSchedulePolicy`). */
  schedule: {
    /** What `idle` and `recycle` may do: nudge the agent (`hint`) or also run the job (`job`). */
    level: "hint",
    /** A hint with the same findings is not repeated within this time. */
    hintCooldownMs: 24 * 60 * 60_000,
    /** Share the entry note must grow by to repeat a hint within the cooldown. */
    hintGrowth: 0.25,
  },
  /** `LineageOptions` (`defaultLineageOptions`). */
  lineage: {
    /** Minimum similarity for a new line to count as derived from a removed one. */
    derivedThreshold: 0.5,
    /** Most `derivedFrom` entries per line. */
    maxDerived: 3,
    /** Most anchors kept per line. */
    maxAnchors: 8,
  },
  /** `openMemory` (`MemoryPolicy`, `defaultMemoryPolicy`); layout, guard, health, upkeep and budget come from the groups above. */
  policy: {
    /** Short reference aliases: none. */
    aliases: {},
    /** Time zone for daily counters. */
    timeZone: "UTC",
    /** Tombstones kept for restores and derivation chains. */
    maxTombstones: 2000,
  },
  /** `MemorySpace.apply` / `write` (`ApplyOptions`). */
  apply: {
    /** Who is present: `turn` (the owner may ask for anything) or `job` (unattended). */
    mode: "turn",
    /** Times a write is worked out again because another process wrote in between, before it is refused. */
    attempts: 20,
  },
  /** `FileView.capture`. */
  capture: {
    /** Mode the captured changes are applied in. */
    mode: "turn",
  },
  /** `noteTitle`. */
  noteTitle: {
    /** Most characters of a note title; longer ones are clipped with an ellipsis. */
    maxChars: 40,
  },
  /** `catalog`. */
  catalog: {
    /** Most characters of each catalog entry's title. */
    titleChars: 40,
    /** Most characters of each catalog entry's excerpt (`noteExcerpt`). */
    excerptChars: 80,
  },
  /** `memorySource` (`MemorySourceOptions`). */
  memorySource: {
    /** Context source id (block ids are `<id>.entry`, `<id>.catalog`). */
    id: "memory",
    /** Ref kind for notes (`MEMORY_REF_KIND`). */
    kind: noteRefKind,
    /** `memorySpaces`: most tokens, of all spaces together, that tell what others changed in notes the session read. Under the drift that recycles a session (`deriveContextBudget`). */
    changesTokens: 400,
  },
  /** `memoryResolver`. */
  memoryResolver: {
    /** Resolver id. */
    id: "memory",
    /** Ref kind it resolves. */
    kind: noteRefKind,
  },
  /** `memoryCorpus`. */
  memoryCorpus: {
    /** Index source name of the notes. */
    source: "memory",
  },
  /** `memoryTools`, `stageTools`. */
  tools: {
    /** Tool name prefix. */
    prefix: "memory_",
    /** The search tool's `limit` when the call gives none. */
    searchLimit: 20,
  },
  /** `createMemoryStore` (`MemoryStoreOptions`). */
  memoryStore: {
    /** Store id. */
    id: "memory",
  },
  /** `createFsStore` (`FsStoreOptions`). */
  fsStore: {
    /** Who external edits (files changed outside the store) are attributed to, when `external` does not say. */
    externalAuthor: "owner",
    /** `HistoryLimits`: how many versions, or days after they were replaced, to keep; none: everything. */
    history: {},
  },
  /** `createPgStore` (`PgStoreOptions`). */
  pgStore: {
    /** Table name prefix; several deployments share one database by prefix. */
    prefix: "memory_",
  },
  /** `createSqliteStore` (`SqliteStoreOptions`). */
  sqliteStore: {
    /** `PRAGMA busy_timeout` (ms): wait this long for another process's write lock. */
    busyTimeoutMs: 5000,
  },
} as const;
