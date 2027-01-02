/** Every default of @rien7/agent/kit, in one place (docs/defaults.md lists them). */
export const kitDefaults = {
  /** `createAgent` (`AgentOptions`) and `assemble` (`AssembleSpec`). */
  agent: {
    /** Its context conversation, from its member id. */
    conversation: (id: string) => `agent:${id}`,
    /** Recall over the agent's streams and plugins' resolvers. */
    recall: true,
    /** The runtime trace as opening context. */
    trace: true,
    /** Receipts for writes, so a resumed turn does not do them again. */
    receipts: true,
    /** Why a post was refused: `writesTo` did not let it go there. */
    refused:
      "this chat is not one you may write to: it reaches someone who is not a contact",
  },
  /** An agent's other runs (`Runs`). */
  runs: {
    /** How long a run with nothing to do stays open. */
    idleMs: 15 * 60_000,
    /** Most open at once, the main one not counted. */
    max: 4,
    /** After one could not be opened, it is tried again after this long; each failure in a row doubles it, up to `retryMaxMs`. */
    retryMs: 5_000,
    retryMaxMs: 10 * 60_000,
    /** A run whose spec changed closes once its turn and its calls are over. Work beside them (idle work, the runtime's own) it ends first too, but for this long at most once something waits for the run. */
    workMs: 60_000,
    /** How often to look for what another process wrote for a run that is closed (`run.tickMs`, where the host gives it). */
    lookMs: 10 * 60_000,
    /** Of what the agent wrote in a run's streams from another run: most entries it is told at once. */
    elsewhere: 10,
  },
  /** The kit's telemetry (`KitOptions.telemetry`). */
  telemetry: {
    /** Recent turns remembered per agent, so a resend joins its trace and a follow-up links to its turn. */
    turns: 50,
    /** How long closing an agent waits for its telemetry to be stored or sent. */
    flushMs: 5_000,
  },
  /** "Typing" in the chats a turn is about (`Bridge.typing`). */
  typing: {
    /** How long one call is taken to show, for a bridge that does not say (`Bridge.typingMs`). */
    showsMs: 5_000,
    /** It is called again after this share of that. */
    again: 0.8,
  },
  /** `createReceipts`. */
  receipts: {
    /** A done call's result is kept whole up to this size (as JSON); a bigger one keeps its text, cut to it. */
    resultChars: 4_000,
  },
  /** `Mounts`: plugins used by mount point. */
  mounts: {
    /** The parameter that says which one a call is for. */
    param: "mount",
    /** What it says of itself. */
    about: (param: string) => `Which ${param} the call is for.`,
  },
  /** `ToolSet`. */
  toolSet: {
    /** Carried by every session (not found through the catalog). */
    exposure: "always",
  },
  /** `inboxApprove` (`InboxApproveOptions`). */
  approvals: {
    /** How long an answer to a held call stays good for its retry. */
    onceMs: 60 * 60_000,
    /** How long after it was held a call may still be run on its answer (`apply`); then it expires. */
    applyMs: 24 * 60 * 60_000,
    /** Wait this long for an answer before a held call fails `held`. */
    waitMs: 0,
    /** Who writes asks. */
    member: { id: "approvals", kind: "system", name: "approvals" },
  },
  /** `askPersonTool`. */
  askPerson: {
    /** Before the tool's name (the inbox tools' prefix). */
    prefix: "",
  },
  /** `asksIn` (`limit`). */
  asks: {
    /** Recent entries searched for asks. */
    limit: 200,
  },
  /** `asyncTool` (`AsyncToolSpec`). */
  asyncTool: {
    /** Most a job may take. */
    jobTimeoutMs: 30 * 60_000,
    /** Who writes results. */
    author: { id: "jobs", kind: "system", name: "jobs" },
  },
  /** `judgeScreen` (`JudgeScreenOptions`). */
  judgeScreen: {
    /** The probability of yes that wakes. */
    threshold: 0.6,
    /** Judge calls allowed in the last hour. */
    perHour: 60,
    /** Judge calls allowed in the last day. */
    perDay: 500,
    /** Holds after a transient failure before skipping. */
    retries: 3,
    /** How long each hold is. */
    retryMs: 60_000,
    /** Judge calls at once within one screening. */
    concurrency: 4,
  },
  /** `createJournal` and the `journal` plugin (`JournalPluginOptions`). */
  journal: {
    /** Turns kept (and screenings; the page size of `list` and `screens`). */
    keep: 50,
    /** Steps kept per turn. */
    maxSteps: 200,
    /** A running turn's steps are stored at most this long after the first unsaved one, together; its start and its end at once. */
    flushMs: 1_000,
  },
  /** MCP servers the kit serves (`mcpPlugin`, `loadPlugin`; `ServerPolicy`). */
  mcp: {
    /** A server with more tools than this is found through the catalog, unless its policy says how. */
    discoverAbove: 16,
    /** A server's own instructions, cut to this many characters. */
    instructionsChars: 2_000,
    /** Why a call is held when a plugin's policy asks before it (`ServerPolicy.ask`). */
    askReason: "the host's policy for this plugin asks before this call",
    /** After a connect failed, calls fail at once for this long, without trying (`failFastMs`). */
    failFastMs: 60_000,
    /** A server with no call in flight for this long is closed (`idleMs`); the next call connects again. */
    idleMs: 10 * 60_000,
    /** How long after a server said its tools changed they are read again, so that several changes are one. */
    relistMs: 100,
    /** Compiled input schemas kept, for every agent of the process: a list that comes again is not compiled again. */
    schemasKept: 1_000,
    /** What is wrong with one call's input is told up to this many times; the rest are counted. */
    issuesMax: 20,
    /** Most characters of each (an `enum` may be long). */
    issueChars: 300,
    /** What the call path allows a call over its own limit (`timeoutMs`), so that the failure says whether it was sent. */
    timeoutGraceMs: 1_000,
    /** How long a person has to answer the forms a server asks for during one call, all together (`formWaitMs`); the call's own time stands still meanwhile. 0: every form is declined. */
    formWaitMs: 5 * 60_000,
    /** Most resources, resource templates and prompts that are kept of a server's lists, each. */
    listMax: 1_000,
    /** How long a prompt a person asked for, or a page of a resource, may take to come. */
    readMs: 30_000,
    /** Resources whose text is kept while it is read page by page. */
    pagesKept: 8,
    /** How long a person has to complete a login (`McpLoginOptions.loginMs`). */
    loginMs: 10 * 60_000,
    /** Where a login leads back to when the host does not say (`McpLoginOptions.redirectUrl`): nothing need listen there, the person copies the address. */
    redirectUrl: "http://127.0.0.1/callback",
    /** What the kit registers as with an authorization server (`McpLoginOptions.clientName`). */
    clientName: "agent-kit",
    /** Most one request to an authorization server may take. */
    authTimeoutMs: 30_000,
  },
  /** `skillsCatalogSource`. */
  skillsCatalog: {
    /** Tokens of catalog lines in the opening, of the context window; the rest are counted, not listed. */
    share: 0.04,
    /** Most characters of them, whatever the window. */
    chars: 16_000,
  },
  /** `skillReadTool`. */
  skillRead: {
    /** The tool's name; the catalog (`skillsCatalogSource`) names it too. */
    name: "skill_read",
  },
  /** `sqliteKv` (`SqliteKvOptions`) and `pgKv` (`PgKvOptions`). */
  kv: {
    /** Table name prefix: the table is `<prefix>kv`. */
    prefix: "kit_",
    /** `PRAGMA busy_timeout` (ms) of a SQLite connection: wait this long for another process's write lock. */
    busyTimeoutMs: 5000,
    /** `erase`: when a reader kept the WAL from being emptied, try again after this long. */
    eraseRetryMs: 5000,
  },
  /** The `reminders` plugin (`RemindersOptions`). */
  reminders: {
    /** Who writes them. */
    clock: { id: "clock", kind: "system", name: "reminder" },
    /** The key of the default store, `kvReminderStore(ctx.kv(), storeKey)`. */
    storeKey: "reminders",
  },
  /** The `watches` plugin (`WatchesOptions`). */
  watches: {
    /** Who writes them. */
    clock: { id: "watch", kind: "system", name: "watch" },
    /** The key of the default store, `kvWatchStore(ctx.kv(), storeKey)`. */
    storeKey: "watches",
    /** How a due one wakes the agent: as something that happened. A host with a screen may have it decide (`screen`). */
    wake: "auto",
    /** After a `look` that threw, try again this long after (ms). */
    retryMs: 300_000,
  },
  /** The `contacts` plugin (`ContactsOptions`, `Contact`). */
  contacts: {
    /** Before the tools' names. */
    prefix: "",
    /** `Stream.kind` of a conversation it creates. */
    kind: "chat",
    /** Chats opened with one contact that are remembered as theirs, the newest. */
    opened: 200,
  },
  /** The `agent-peers` plugin (`AgentPeersOptions`). */
  agentPeers: {
    /** Turns for an agent's streams since a person looked, at which the stream is told. */
    notice: 30,
    /** Turns since a person looked, at which its streams wake no more turns until one does. */
    limit: 60,
    /** Most turns a minute driven by other agents' messages: a ceiling on cost only. */
    agentPerMinute: 30,
    /** Who writes the notices. */
    member: { id: "agent-peers", kind: "system", name: "agent-peers" },
    /** Whether a peer's messages stop waiting once read. */
    readIsEnough: false,
    /** Whether the agent sees that a peer is working on a reply, or gone. */
    status: false,
    /** Streams with one peer whose place is kept, the last written in: where attention shown while down is looked for. */
    marks: 200,
    /** How often to look for a person's attention from other processes while something is parked. */
    checkMs: 30_000,
  },
  /** The `crew` plugin (`CrewPluginOptions`, `CrewPlugin`). */
  crew: {
    /** Workers' approvals (`worker.approvals`). */
    approvals: "owner",
    /** Who is asked what a worker asks (`questions`): the people of the task's origin, or the lead. */
    questions: "origin",
    /** Recall over a worker's task (`worker.recall`). */
    recall: false,
    /** Last actions in `activity`. */
    actions: 30,
  },
  /** The `memory` plugin (`MemoryPluginOptions`, `MemoryUpkeepOptions`, `MemoryJobOptions`). */
  memory: {
    /** Hints at idle points (`upkeep.hints`). */
    hints: true,
    /** The findings a hint tells the agent of (`upkeep.hintKinds`). Not `stale`: whether a note still holds is for a person to say. */
    hintKinds: [
      "entry_over_budget",
      "note_too_large",
      "stray_file",
      "unsourced",
    ],
    /** For evidence times and the daily run (`upkeep.timeZone`). */
    timeZone: "UTC",
    /** Failed daily runs a day before it waits for the next (`upkeep.job.maxFailures`). */
    maxFailures: 3,
  },
} as const;
