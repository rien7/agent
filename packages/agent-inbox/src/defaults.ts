/** Every default of @rien7/agent/inbox, in one place (docs/defaults.md lists them). */
export const inboxDefaults = {
  /** `createInbox` (`InboxOptions`). */
  inbox: {
    /** Waits between sync attempts of one delivery (ms); the last repeats. */
    backoff: [5_000, 30_000, 2 * 60_000, 10 * 60_000],
    /** Attempts before a delivery is marked failed. */
    maxAttempts: 8,
  },
  /** `Stream`. */
  stream: {
    /** When the stream leaves a reader's inbox: once nothing is unread. */
    settle: "read",
  },
  /** `Inbox.ingest` (`IngestInput`). */
  ingest: {
    /** Kind of an inbound entry. */
    kind: "message",
  },
  /** `Inbox.append` (`AppendInput`). */
  append: {
    /** Kind of an appended entry. */
    kind: "message",
  },
  /** `Inbox.read` (`ReadOptions`). */
  read: {
    /** Most entries in a page. */
    limit: 20,
    /** Most characters of text in a page; a longer entry comes alone, cut. */
    maxChars: 8000,
  },
  /** `Inbox.earlier` (`EarlierOptions`). */
  earlier: {
    /** Most entries in a page. */
    limit: 20,
    /** Most characters of text in a page; a longer entry comes alone, cut. */
    maxChars: 8000,
  },
  /** `findAttachment`. */
  findAttachment: {
    /** The newest entries of each stream that are looked at. */
    entries: 500,
  },
  /** `Inbox.sync`. */
  sync: {
    /** Most due deliveries taken in one sync. */
    limit: 50,
  },
  /** `Inbox.changes`. */
  changes: {
    /** Most change-log entries in a page. */
    limit: 100,
  },
  /** `Inbox.kept` (`KeptOptions`). */
  kept: {
    /** Most entries given at once. */
    limit: 100,
  },
  /** `Inbox.consume` (`ConsumeOptions`). */
  consume: {
    /** Where a consumer the store has no position for starts: only what comes next. */
    from: "now",
    /** How often to look for entries without being told (other processes, retries). */
    everyMs: 10_000,
    /** Failures in a row on one entry before it is skipped. */
    maxFailures: 5,
  },
  /** `inboxSource` (`InboxSourceOptions`). */
  inboxSource: {
    /** Context source id. */
    id: "inbox",
    /** Characters of unread entries per focused stream. */
    maxChars: 6000,
    /** Most inbox lines for the other streams. */
    lines: 20,
    /** Entries already read repeated per focused stream, once per session. */
    recent: 6,
    /** Characters of those repeated entries. */
    recentChars: 2000,
  },
  /** `inboxTools` (`InboxToolsOptions`), `inboxToolNames`, `inboxText`. */
  inboxTools: {
    /** Tool name prefix: none. */
    prefix: "",
    /** Characters per read page. */
    pageChars: 8000,
    /** Most characters a read may give when something can go with the entries (`carry`). */
    carryChars: 1_000_000,
  },
  /** Conversations with other agents. */
  agents: {
    /** What a conversation opened with an agent starts with, before the first message (the kit's `agentPeers`). */
    note: "This is a message from an agent. Replying is optional: reply only when you have something to add. Having read it is enough; it needs no acknowledgement.",
  },
  /** `runBridges` (`RunBridgesOptions`). */
  bridges: {
    /** Waits before a bridge whose `connect` ended is connected again; the last repeats, and a connection that outlived its wait starts over. */
    reconnectMs: [1_000, 5_000, 30_000, 60_000],
    /** How long closing waits for bridges to stop. */
    closeMs: 3_000,
  },
  /** `createSqliteStore` (`SqliteInboxOptions`). */
  sqliteStore: {
    /** Table name prefix; several inboxes share a file by prefix. */
    prefix: "inbox_",
    /** `PRAGMA busy_timeout` (ms): wait this long for another process's write lock. */
    busyTimeoutMs: 5000,
  },
  /** `createPgStore` (`PgInboxOptions`). */
  pgStore: {
    /** Table name prefix; several inboxes share a database by prefix. */
    prefix: "inbox_",
  },
} as const;
