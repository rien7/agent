# Defaults

Every value a package uses when an option is not given, by package. Each package keeps its defaults in one exported object in `src/defaults.ts` (`runDefaults`, `kitDefaults`…); code and option comments refer to it, so a value is written once. This file is generated from those modules (`bun scripts/defaults.ts`); a test fails when it is out of date.

## @rien7/agent/bridges: `bridgesDefaults`

### `protocolServer`: `serveBridge` (`ServeBridgeOptions`).

| Key | Default | What |
| --- | --- | --- |
| `maxChars` | `20_000` | Most characters of a message's text (`limits.maxChars`). |
| `maxAttachments` | `20` | Most attachments of a message. |
| `heartbeatMs` | `8_000` | A quiet event stream says it is alive this often. |
| `everyMs` | `5_000` | How often an event stream looks for entries without being told (other processes). |
| `page` | `100` | Entries read from the record at a time. |
| `readScan` | `50` | Entries looked back through for the last one the peer knows, for a read receipt. |
| `messages` | `50` | Entries looked through, of what is unread and of what the turn was given, for the peer's messages in an activity. |

### `protocolClient`: `protocolBridge` (`ProtocolBridgeOptions`).

| Key | Default | What |
| --- | --- | --- |
| `timeoutMs` | `30_000` | A request (not the event stream) taking longer fails, and may be retried. |
| `silenceMs` | `30_000` | An event stream silent this long is taken for dead: longer than a server's heartbeat. |
| `activityChats` | `500` | Most chats the other side's activity is kept of; of more it is not taken. |
| `activityAgents` | `32` | Most agents of the other side whose activity is kept in one chat; of more it is not taken. |
| `activityItems` | `100` | Most items of each list in an activity; the rest is cut (of messages, the oldest). |

### `messenger`: What `telegramBridge`, `wechatBridge` and `larkBridge` have in common.

| Key | Default | What |
| --- | --- | --- |
| `timeoutMs` | `15_000` | An ordinary request taking longer fails, and may be retried. |
| `fileTimeoutMs` | `60_000` | The same for one that carries a file. |
| `maxFileBytes` | `52_428_800` | A larger file that comes in is not taken. |
| `expiredPauseMs` | `3_600_000` | After the platform refused the account: asked again this much later, unless given another account before. |
| `emptyPollGapMs` | `1_000` | At least this long from one empty poll to the next. |
| `quoteChars` | `200` | Most characters of a quoted message in `MessengerText.quote`. |

### `telegram`: `telegramBridge` (`TelegramBridgeOptions`).

| Key | Default | What |
| --- | --- | --- |
| `baseUrl` | `"https://api.telegram.org"` | The Bot API server. |
| `maxChars` | `4_096` | Most characters of a message (Telegram's own limit). |
| `captionChars` | `1_024` | Text up to this long goes as the caption of the first file (Telegram's own limit). |
| `photoBytes` | `10_485_760` | A larger image goes as a document (Telegram's own limit for photos). |
| `pollSeconds` | `30` | How long one poll waits for something to come. |
| `typingMs` | `5_000` | How long "typing" shows after one call (Telegram's own time). |

### `wechat`: `wechatBridge` (`WechatBridgeOptions`) and `wechatLogin`.

| Key | Default | What |
| --- | --- | --- |
| `baseUrl` | `"https://ilinkai.weixin.qq.com"` | The iLink bot API, before an account says otherwise. |
| `cdnUrl` | `"https://novac2c.cdn.weixin.qq.com/c2c"` | Where the bytes of images and files are, encrypted. |
| `maxChars` | `2_000` | Most characters of a message: iLink names no limit, this keeps each one readable. |
| `windowMs` | `86_400_000` | How long after their last message someone can still be written to. Tencent names no time; this is on the safe side. |
| `pollTimeoutMs` | `45_000` | A poll taking longer is given up and asked again: longer than iLink holds one (35 s). |
| `typingMs` | `10_000` | "Typing" goes away this long after `typing` was last called. |
| `loginGapMs` | `1_000` | Between two questions about a login's QR code that brought nothing. |
| `botAgent` | `"agent"` | What the client calls itself to iLink (`bot_agent`). |

### `lark`: `larkBridge` (`LarkBridgeOptions`) and `larkBot`.

| Key | Default | What |
| --- | --- | --- |
| `feishuUrl` | `"https://open.feishu.cn"` | The open platform of Feishu (`region: "feishu"`). |
| `larkUrl` | `"https://open.larksuite.com"` | The open platform of Lark (`region: "lark"`). |
| `maxChars` | `6_000` | Most characters of a message: a post or a card takes 30 KB, and a character may be 4 bytes. |
| `imageBytes` | `10_485_760` | A larger image goes as a file (the platform's own limit for images). |
| `fileBytes` | `31_457_280` | A larger file is not sent (the platform's own limit for files). |
| `pingMs` | `120_000` | How often the long connection is pinged, until the platform says. |
| `typingEmoji` | `"Typing"` | The reaction on their last message that shows a reply is being written (the platform's `emoji_type`). |
| `typingMs` | `5_000` | How long one `typing` shows; it is taken away after three times this unless said again. |
| `forwardMax` | `100` | Most messages of a forward that are written into the record; the rest are counted. |

## @rien7/agent/context: `contextDefaults`

### `context`: `createContext` (`ContextOptions`).

| Key | Default | What |
| --- | --- | --- |
| `separator` | `"\n\n"` | Between the context and the user's text. |
| `keepTurns` | `20` | Turn records kept per conversation (to replay a resend); at least 1. |
| `traceMs` | `1_000` | The trace is stored at most this long (ms) after it changed; at once when a turn ends. |
| `openingBlocks` | `"opening"` | How `opening` blocks reach a new session: with the stable ones, or in front of its first message. |

### `budget`: `deriveContextBudget` / `windowOf`.

| Key | Default | What |
| --- | --- | --- |
| `window` | `128_000` | Context window in tokens when the runtime reports none and the surface declares none. |

### `shares`: `deriveContextBudget` shares (`ContextOptions.shares`).

| Key | Default | What |
| --- | --- | --- |
| `stable` | `0.1` | Opening (stable) context, of the window. |
| `turnCap` | `0.012` | One turn's turn + once blocks, of the window. |
| `turnTotal` | `0.12` | All turn + once blocks of one session, of the window; when spent the session is recycled. |
| `drift` | `0.5` | Accumulated stable drift that calls for a recycle, of `turnCap`. |

### `policy`: `decide` (`LifecyclePolicy`, `ContextOptions.policy`).

| Key | Default | What |
| --- | --- | --- |
| `compactions` | `3` | Completed compactions after which the session is recycled. |
| `coldIdleMs` | `60 * 60_000` | Idle this long with a large context: recycle instead of recomputing the cache. |
| `coldIdleShortCacheMs` | `12 * 60_000` | The same, when the runtime reports a five-minute cache. |
| `coldShare` | `0.5` | "Large": context tokens at least this share of the window. |
| `compactShare` | `0.6` | At an idle point past this share of the window, ask for a compaction, or recycle where the runtime cannot compact. |
| `retryMs` | `6 * 60 * 60_000` | After a recycle failed, hold further recycles back this long. |

### `rates`: Token estimates (`TokenRates`, `ContextOptions.rates`).

| Key | Default | What |
| --- | --- | --- |
| `cjk` | `1` | Tokens per CJK ideograph, kana or hangul character. |
| `other` | `0.3` | Tokens per other non-space character. |
| `space` | `0.1` | Tokens per whitespace run. |

### `toolBudgets`: `contextTools` budgets (`ToolBudgets`, `ContextOptions.toolBudgets`).

| Key | Default | What |
| --- | --- | --- |
| `card` | `2000` | Tokens of a resolved card's text (also `engine.resolve` without `budget`). |
| `snippet` | `80` | Tokens per message in search hits. |
| `message` | `300` | Tokens per message read around a hit. |
| `hits` | `30` | Most hits a search may ask for. |
| `around` | `10` | Most messages each side of one read. |

### `tools`: `contextTools` and the arguments of the tools it builds.

| Key | Default | What |
| --- | --- | --- |
| `prefix` | `"context_"` | Prefix of the tool names. |
| `search` | `{ limit: 10 }` | Search tool: hits when `limit` is omitted (capped at `toolBudgets.hits`). |
| `read` | `{ before: 3, after: 3 }` | Read tool: messages each side when `before`/`after` are omitted (capped at `toolBudgets.around`). |

### `recall`: `Recall`.

| Key | Default | What |
| --- | --- | --- |
| `source` | `"conversation"` | The index source of conversations. |

### `conversationCorpus`: `conversationCorpus` options.

| Key | Default | What |
| --- | --- | --- |
| `source` | `"conversation"` | The index source the corpus writes. |

### `conversationResolver`: `conversationResolver` options.

| Key | Default | What |
| --- | --- | --- |
| `id` | `"conversation"` | The resolver id. |

### `traceSource`: `traceSource` (`TraceSourceOptions`).

| Key | Default | What |
| --- | --- | --- |
| `id` | `"trace"` | Source id and block id prefix. |
| `planMaxAgeMs` | `2 * 60 * 60_000` | A todo list older than this is not shown. |
| `actions` | `15` | Actions shown after a cold recycle. |
| `warmActions` | `30` | Actions shown after a warm recycle. |
| `notes` | `2` | Last notes shown when warm. |
| `noteTokens` | `400` | Tokens per note. |
| `turnBefore` | (text, 218 characters) | Before the list of what a turn already did, in the session it goes on in (`turnText`). |
| `turnAfter` | (text, 122 characters) | After that list. |

### `block`: `Block` fields.

| Key | Default | What |
| --- | --- | --- |
| `priority` | `0` | Packing order when over budget: higher is kept at full level first. |

### `surface`: `Surface` fields.

| Key | Default | What |
| --- | --- | --- |
| `toolChanges` | `"none"` | How a running session takes a changed tool list, when unknown. |

## @rien7/agent/inbox: `inboxDefaults`

### `inbox`: `createInbox` (`InboxOptions`).

| Key | Default | What |
| --- | --- | --- |
| `backoff` | `[5_000, 30_000, 2 * 60_000, 10 * 60_000]` | Waits between sync attempts of one delivery (ms); the last repeats. |
| `maxAttempts` | `8` | Attempts before a delivery is marked failed. |

### `stream`: `Stream`.

| Key | Default | What |
| --- | --- | --- |
| `settle` | `"read"` | When the stream leaves a reader's inbox: once nothing is unread. |

### `ingest`: `Inbox.ingest` (`IngestInput`).

| Key | Default | What |
| --- | --- | --- |
| `kind` | `"message"` | Kind of an inbound entry. |

### `append`: `Inbox.append` (`AppendInput`).

| Key | Default | What |
| --- | --- | --- |
| `kind` | `"message"` | Kind of an appended entry. |

### `read`: `Inbox.read` (`ReadOptions`).

| Key | Default | What |
| --- | --- | --- |
| `limit` | `20` | Most entries in a page. |
| `maxChars` | `8000` | Most characters of text in a page; a longer entry comes alone, cut. |

### `earlier`: `Inbox.earlier` (`EarlierOptions`).

| Key | Default | What |
| --- | --- | --- |
| `limit` | `20` | Most entries in a page. |
| `maxChars` | `8000` | Most characters of text in a page; a longer entry comes alone, cut. |

### `findAttachment`: `findAttachment`.

| Key | Default | What |
| --- | --- | --- |
| `entries` | `500` | The newest entries of each stream that are looked at. |

### `sync`: `Inbox.sync`.

| Key | Default | What |
| --- | --- | --- |
| `limit` | `50` | Most due deliveries taken in one sync. |

### `changes`: `Inbox.changes`.

| Key | Default | What |
| --- | --- | --- |
| `limit` | `100` | Most change-log entries in a page. |

### `kept`: `Inbox.kept` (`KeptOptions`).

| Key | Default | What |
| --- | --- | --- |
| `limit` | `100` | Most entries given at once. |

### `consume`: `Inbox.consume` (`ConsumeOptions`).

| Key | Default | What |
| --- | --- | --- |
| `from` | `"now"` | Where a consumer the store has no position for starts: only what comes next. |
| `everyMs` | `10_000` | How often to look for entries without being told (other processes, retries). |
| `maxFailures` | `5` | Failures in a row on one entry before it is skipped. |

### `inboxSource`: `inboxSource` (`InboxSourceOptions`).

| Key | Default | What |
| --- | --- | --- |
| `id` | `"inbox"` | Context source id. |
| `maxChars` | `6000` | Characters of unread entries per focused stream. |
| `lines` | `20` | Most inbox lines for the other streams. |
| `recent` | `6` | Entries already read repeated per focused stream, once per session. |
| `recentChars` | `2000` | Characters of those repeated entries. |

### `inboxTools`: `inboxTools` (`InboxToolsOptions`), `inboxToolNames`, `inboxText`.

| Key | Default | What |
| --- | --- | --- |
| `prefix` | `""` | Tool name prefix: none. |
| `pageChars` | `8000` | Characters per read page. |
| `carryChars` | `1_000_000` | Most characters a read may give when something can go with the entries (`carry`). |

### `agents`: Conversations with other agents.

| Key | Default | What |
| --- | --- | --- |
| `note` | (text, 152 characters) | What a conversation opened with an agent starts with, before the first message (the kit's `agentPeers`). |

### `bridges`: `runBridges` (`RunBridgesOptions`).

| Key | Default | What |
| --- | --- | --- |
| `reconnectMs` | `[1_000, 5_000, 30_000, 60_000]` | Waits before a bridge whose `connect` ended is connected again; the last repeats, and a connection that outlived its wait starts over. |
| `closeMs` | `3_000` | How long closing waits for bridges to stop. |

### `sqliteStore`: `createSqliteStore` (`SqliteInboxOptions`).

| Key | Default | What |
| --- | --- | --- |
| `prefix` | `"inbox_"` | Table name prefix; several inboxes share a file by prefix. |
| `busyTimeoutMs` | `5000` | `PRAGMA busy_timeout` (ms): wait this long for another process's write lock. |

### `pgStore`: `createPgStore` (`PgInboxOptions`).

| Key | Default | What |
| --- | --- | --- |
| `prefix` | `"inbox_"` | Table name prefix; several inboxes share a database by prefix. |

## @rien7/agent/index: `indexDefaults`

### `memory`: `createMemoryIndex`.

| Key | Default | What |
| --- | --- | --- |
| `id` | `"memory"` | The index's id. |

### `sqlite`: `createSqliteIndex`.

| Key | Default | What |
| --- | --- | --- |
| `id` | `"sqlite"` | The index's id. |
| `busyTimeoutMs` | `5000` | `PRAGMA busy_timeout` (ms): wait this long for another process's write lock. |

### `pg`: `createPgIndex` (`PgIndexOptions`); its default id is `pg:<prefix>`.

| Key | Default | What |
| --- | --- | --- |
| `prefix` | `"idx_"` | Table name prefix, so several indexes can share one database. |

### `sync`: `syncIndex`.

| Key | Default | What |
| --- | --- | --- |
| `batch` | `100` | Documents loaded and upserted at a time. |

## @rien7/agent/judge: `judgeDefaults`

### `http`: `openaiDecisions` and `systemOne` (`HttpJudgeOptions`).

| Key | Default | What |
| --- | --- | --- |
| `preamble` | (text, 238 characters) | What every request says before the caller's instructions (`judgePreamble`). |
| `timeoutMs` | `10_000` | One attempt taking longer fails (and may be retried). |
| `retries` | `2` | Retries after the first attempt (429, 5xx, network errors, timeouts). |
| `backoffMs` | `[1_000, 4_000]` | The wait before each retry, unless `Retry-After` says otherwise. |
| `deadlineMs` | `25_000` | All attempts together, waits included. |

### `openaiDecisions`: `openaiDecisions`.

| Key | Default | What |
| --- | --- | --- |
| `model` | `"gpt-6-luna"` | The model asked. |
| `url` | `"https://api.openai.com/v1/decisions"` | The OpenAI Decisions endpoint. |

### `systemOne`: `systemOne`.

| Key | Default | What |
| --- | --- | --- |
| `model` | `"jev-latest"` | The model asked. |
| `url` | `"https://api.typesafe.ai/v1/systemone"` | The TypeSafe System One endpoint. |

## @rien7/agent/kit: `kitDefaults`

### `agent`: `createAgent` (`AgentOptions`) and `assemble` (`AssembleSpec`).

| Key | Default | What |
| --- | --- | --- |
| `conversation` | `(id: string) => `agent:${id}`` | Its context conversation, from its member id. |
| `recall` | `true` | Recall over the agent's streams and plugins' resolvers. |
| `trace` | `true` | The runtime trace as opening context. |
| `receipts` | `true` | Receipts for writes, so a resumed turn does not do them again. |
| `refused` | (text, 78 characters) | Why a post was refused: `writesTo` did not let it go there. |

### `runs`: An agent's other runs (`Runs`).

| Key | Default | What |
| --- | --- | --- |
| `idleMs` | `15 * 60_000` | How long a run with nothing to do stays open. |
| `max` | `4` | Most open at once, the main one not counted. |
| `retryMs` | `5_000` | After one could not be opened, it is tried again after this long; each failure in a row doubles it, up to `retryMaxMs`. |
| `retryMaxMs` | `10 * 60_000` |  |
| `workMs` | `60_000` | A run whose spec changed closes once its turn and its calls are over. Work beside them (idle work, the runtime's own) it ends first too, but for this long at most once something waits for the run. |
| `lookMs` | `10 * 60_000` | How often to look for what another process wrote for a run that is closed (`run.tickMs`, where the host gives it). |
| `elsewhere` | `10` | Of what the agent wrote in a run's streams from another run: most entries it is told at once. |

### `telemetry`: The kit's telemetry (`KitOptions.telemetry`).

| Key | Default | What |
| --- | --- | --- |
| `turns` | `50` | Recent turns remembered per agent, so a resend joins its trace and a follow-up links to its turn. |
| `flushMs` | `5_000` | How long closing an agent waits for its telemetry to be stored or sent. |

### `typing`: "Typing" in the chats a turn is about (`Bridge.typing`).

| Key | Default | What |
| --- | --- | --- |
| `showsMs` | `5_000` | How long one call is taken to show, for a bridge that does not say (`Bridge.typingMs`). |
| `again` | `0.8` | It is called again after this share of that. |

### `receipts`: `createReceipts`.

| Key | Default | What |
| --- | --- | --- |
| `resultChars` | `4_000` | A done call's result is kept whole up to this size (as JSON); a bigger one keeps its text, cut to it. |

### `mounts`: `Mounts`: plugins used by mount point.

| Key | Default | What |
| --- | --- | --- |
| `param` | `"mount"` | The parameter that says which one a call is for. |
| `about` | `(param: string) => `Which ${param} the call is for.`` | What it says of itself. |

### `toolSet`: `ToolSet`.

| Key | Default | What |
| --- | --- | --- |
| `exposure` | `"always"` | Carried by every session (not found through the catalog). |

### `approvals`: `inboxApprove` (`InboxApproveOptions`).

| Key | Default | What |
| --- | --- | --- |
| `onceMs` | `60 * 60_000` | How long an answer to a held call stays good for its retry. |
| `applyMs` | `24 * 60 * 60_000` | How long after it was held a call may still be run on its answer (`apply`); then it expires. |
| `waitMs` | `0` | Wait this long for an answer before a held call fails `held`. |
| `member` | `{ id: "approvals", kind: "system", name: "approvals" }` | Who writes asks. |

### `askPerson`: `askPersonTool`.

| Key | Default | What |
| --- | --- | --- |
| `prefix` | `""` | Before the tool's name (the inbox tools' prefix). |

### `asks`: `asksIn` (`limit`).

| Key | Default | What |
| --- | --- | --- |
| `limit` | `200` | Recent entries searched for asks. |

### `asyncTool`: `asyncTool` (`AsyncToolSpec`).

| Key | Default | What |
| --- | --- | --- |
| `jobTimeoutMs` | `30 * 60_000` | Most a job may take. |
| `author` | `{ id: "jobs", kind: "system", name: "jobs" }` | Who writes results. |

### `judgeScreen`: `judgeScreen` (`JudgeScreenOptions`).

| Key | Default | What |
| --- | --- | --- |
| `threshold` | `0.6` | The probability of yes that wakes. |
| `perHour` | `60` | Judge calls allowed in the last hour. |
| `perDay` | `500` | Judge calls allowed in the last day. |
| `retries` | `3` | Holds after a transient failure before skipping. |
| `retryMs` | `60_000` | How long each hold is. |
| `concurrency` | `4` | Judge calls at once within one screening. |

### `journal`: `createJournal` and the `journal` plugin (`JournalPluginOptions`).

| Key | Default | What |
| --- | --- | --- |
| `keep` | `50` | Turns kept (and screenings; the page size of `list` and `screens`). |
| `maxSteps` | `200` | Steps kept per turn. |
| `flushMs` | `1_000` | A running turn's steps are stored at most this long after the first unsaved one, together; its start and its end at once. |

### `mcp`: MCP servers the kit serves (`mcpPlugin`, `loadPlugin`; `ServerPolicy`).

| Key | Default | What |
| --- | --- | --- |
| `discoverAbove` | `16` | A server with more tools than this is found through the catalog, unless its policy says how. |
| `instructionsChars` | `2_000` | A server's own instructions, cut to this many characters. |
| `askReason` | `"the host's policy for this plugin asks before this call"` | Why a call is held when a plugin's policy asks before it (`ServerPolicy.ask`). |
| `failFastMs` | `60_000` | After a connect failed, calls fail at once for this long, without trying (`failFastMs`). |
| `idleMs` | `10 * 60_000` | A server with no call in flight for this long is closed (`idleMs`); the next call connects again. |
| `relistMs` | `100` | How long after a server said its tools changed they are read again, so that several changes are one. |
| `schemasKept` | `1_000` | Compiled input schemas kept, for every agent of the process: a list that comes again is not compiled again. |
| `issuesMax` | `20` | What is wrong with one call's input is told up to this many times; the rest are counted. |
| `issueChars` | `300` | Most characters of each (an `enum` may be long). |
| `timeoutGraceMs` | `1_000` | What the call path allows a call over its own limit (`timeoutMs`), so that the failure says whether it was sent. |
| `formWaitMs` | `5 * 60_000` | How long a person has to answer the forms a server asks for during one call, all together (`formWaitMs`); the call's own time stands still meanwhile. 0: every form is declined. |
| `listMax` | `1_000` | Most resources, resource templates and prompts that are kept of a server's lists, each. |
| `readMs` | `30_000` | How long a prompt a person asked for, or a page of a resource, may take to come. |
| `pagesKept` | `8` | Resources whose text is kept while it is read page by page. |
| `loginMs` | `10 * 60_000` | How long a person has to complete a login (`McpLoginOptions.loginMs`). |
| `redirectUrl` | `"http://127.0.0.1/callback"` | Where a login leads back to when the host does not say (`McpLoginOptions.redirectUrl`): nothing need listen there, the person copies the address. |
| `clientName` | `"agent-kit"` | What the kit registers as with an authorization server (`McpLoginOptions.clientName`). |
| `authTimeoutMs` | `30_000` | Most one request to an authorization server may take. |

### `skillsCatalog`: `skillsCatalogSource`.

| Key | Default | What |
| --- | --- | --- |
| `share` | `0.04` | Tokens of catalog lines in the opening, of the context window; the rest are counted, not listed. |
| `chars` | `16_000` | Most characters of them, whatever the window. |

### `skillRead`: `skillReadTool`.

| Key | Default | What |
| --- | --- | --- |
| `name` | `"skill_read"` | The tool's name; the catalog (`skillsCatalogSource`) names it too. |

### `kv`: `sqliteKv` (`SqliteKvOptions`) and `pgKv` (`PgKvOptions`).

| Key | Default | What |
| --- | --- | --- |
| `prefix` | `"kit_"` | Table name prefix: the table is `<prefix>kv`. |
| `busyTimeoutMs` | `5000` | `PRAGMA busy_timeout` (ms) of a SQLite connection: wait this long for another process's write lock. |
| `eraseRetryMs` | `5000` | `erase`: when a reader kept the WAL from being emptied, try again after this long. |

### `reminders`: The `reminders` plugin (`RemindersOptions`).

| Key | Default | What |
| --- | --- | --- |
| `clock` | `{ id: "clock", kind: "system", name: "reminder" }` | Who writes them. |
| `storeKey` | `"reminders"` | The key of the default store, `kvReminderStore(ctx.kv(), storeKey)`. |

### `watches`: The `watches` plugin (`WatchesOptions`).

| Key | Default | What |
| --- | --- | --- |
| `clock` | `{ id: "watch", kind: "system", name: "watch" }` | Who writes them. |
| `storeKey` | `"watches"` | The key of the default store, `kvWatchStore(ctx.kv(), storeKey)`. |
| `wake` | `"auto"` | How a due one wakes the agent: as something that happened. A host with a screen may have it decide (`screen`). |
| `retryMs` | `300_000` | After a `look` that threw, try again this long after (ms). |

### `contacts`: The `contacts` plugin (`ContactsOptions`, `Contact`).

| Key | Default | What |
| --- | --- | --- |
| `prefix` | `""` | Before the tools' names. |
| `kind` | `"chat"` | `Stream.kind` of a conversation it creates. |
| `opened` | `200` | Chats opened with one contact that are remembered as theirs, the newest. |

### `agentPeers`: The `agent-peers` plugin (`AgentPeersOptions`).

| Key | Default | What |
| --- | --- | --- |
| `notice` | `30` | Turns for an agent's streams since a person looked, at which the stream is told. |
| `limit` | `60` | Turns since a person looked, at which its streams wake no more turns until one does. |
| `agentPerMinute` | `30` | Most turns a minute driven by other agents' messages: a ceiling on cost only. |
| `member` | `{ id: "agent-peers", kind: "system", name: "agent-peers" }` | Who writes the notices. |
| `readIsEnough` | `false` | Whether a peer's messages stop waiting once read. |
| `status` | `false` | Whether the agent sees that a peer is working on a reply, or gone. |
| `marks` | `200` | Streams with one peer whose place is kept, the last written in: where attention shown while down is looked for. |
| `checkMs` | `30_000` | How often to look for a person's attention from other processes while something is parked. |

### `crew`: The `crew` plugin (`CrewPluginOptions`, `CrewPlugin`).

| Key | Default | What |
| --- | --- | --- |
| `approvals` | `"owner"` | Workers' approvals (`worker.approvals`). |
| `questions` | `"origin"` | Who is asked what a worker asks (`questions`): the people of the task's origin, or the lead. |
| `recall` | `false` | Recall over a worker's task (`worker.recall`). |
| `actions` | `30` | Last actions in `activity`. |

### `memory`: The `memory` plugin (`MemoryPluginOptions`, `MemoryUpkeepOptions`, `MemoryJobOptions`).

| Key | Default | What |
| --- | --- | --- |
| `hints` | `true` | Hints at idle points (`upkeep.hints`). |
| `timeZone` | `"UTC"` | For evidence times and the daily run (`upkeep.timeZone`). |
| `maxFailures` | `3` | Failed daily runs a day before it waits for the next (`upkeep.job.maxFailures`). |

## @rien7/agent/memory: `memoryDefaults`

### `layout`: `Layout` (`defaultLayout`).

| Key | Default | What |
| --- | --- | --- |
| `entry` | `"MEMORY.md"` | The entry note every fresh session reads. |
| `notesDir` | `"notes/"` | Directory of notes, with trailing slash. |
| `extension` | `".md"` | Note file extension, with the dot. |

### `budget`: `deriveBudget`.

| Key | Default | What |
| --- | --- | --- |
| `root` | `4000` | Tokens memory may occupy at the start of a session; every size limit derives from it. |
| `shares` | `{ /** Share for the entry note (also the largest note health accepts). */ entry: 0.6, /** Share for the catalog of no…` | `BudgetShares` (`defaultShares`): shares of the root. |

### `guard`: `GuardPolicy` (`defaultGuardPolicy`).

| Key | Default | What |
| --- | --- | --- |
| `massDeleteRatio` | `0.3` | Share of content characters one write may remove. |
| `massDeleteMinChars` | `400` | Below this many content characters the ratio is not applied. |
| `extensions` | `[".md"]` | File extensions the notes space holds, with the dot. |
| `maxFiles` | `200` | Most files in the notes space. |
| `maxFileBytes` | `64 * 1024` | Most UTF-8 bytes per file. |
| `editedThreshold` | `0.5` | A removed line this similar to an added line counts as edited, not deleted. |

### `violation`: `violationText`: a person's lines quoted in why a write was refused.

| Key | Default | What |
| --- | --- | --- |
| `shownLines` | `3` | Most lines quoted. |
| `shownChars` | `80` | Most characters of each. |

### `health`: `HealthPolicy` (`defaultHealthPolicy`).

| Key | Default | What |
| --- | --- | --- |
| `staleDays` | `90` | A note neither changed nor confirmed for this many days is stale. |
| `duplicateThreshold` | `0.85` | Lines at least this similar (and not identical) are near-duplicates. |
| `duplicateMinChars` | `6` | Lines shorter than this (normalised characters) are not compared for near-duplicates. |
| `maxDuplicates` | `20` | Most duplicate findings. |

### `upkeep`: `UpkeepPolicy` (`defaultUpkeepPolicy`).

| Key | Default | What |
| --- | --- | --- |
| `evidenceTokens` | `12_000` | Token budget for the evidence of one job. |
| `verifyBatch` | `40` | Lines checked per job. |

### `schedule`: `SchedulePolicy` (`defaultSchedulePolicy`).

| Key | Default | What |
| --- | --- | --- |
| `level` | `"hint"` | What `idle` and `recycle` may do: nudge the agent (`hint`) or also run the job (`job`). |
| `hintCooldownMs` | `24 * 60 * 60_000` | A hint with the same findings is not repeated within this time. |
| `hintGrowth` | `0.25` | Share the entry note must grow by to repeat a hint within the cooldown. |

### `lineage`: `LineageOptions` (`defaultLineageOptions`).

| Key | Default | What |
| --- | --- | --- |
| `derivedThreshold` | `0.5` | Minimum similarity for a new line to count as derived from a removed one. |
| `maxDerived` | `3` | Most `derivedFrom` entries per line. |
| `maxAnchors` | `8` | Most anchors kept per line. |

### `policy`: `openMemory` (`MemoryPolicy`, `defaultMemoryPolicy`); layout, guard, health, upkeep and budget come from the groups above.

| Key | Default | What |
| --- | --- | --- |
| `aliases` | `{}` | Short reference aliases: none. |
| `timeZone` | `"UTC"` | Time zone for daily counters. |
| `maxTombstones` | `2000` | Tombstones kept for restores and derivation chains. |

### `apply`: `MemorySpace.apply` / `write` (`ApplyOptions`).

| Key | Default | What |
| --- | --- | --- |
| `mode` | `"turn"` | Who is present: `turn` (the owner may ask for anything) or `job` (unattended). |
| `attempts` | `20` | Times a write is worked out again because another process wrote in between, before it is refused. |

### `capture`: `FileView.capture`.

| Key | Default | What |
| --- | --- | --- |
| `mode` | `"turn"` | Mode the captured changes are applied in. |

### `noteTitle`: `noteTitle`.

| Key | Default | What |
| --- | --- | --- |
| `maxChars` | `40` | Most characters of a note title; longer ones are clipped with an ellipsis. |

### `catalog`: `catalog`.

| Key | Default | What |
| --- | --- | --- |
| `titleChars` | `40` | Most characters of each catalog entry's title. |
| `excerptChars` | `80` | Most characters of each catalog entry's excerpt (`noteExcerpt`). |

### `memorySource`: `memorySource` (`MemorySourceOptions`).

| Key | Default | What |
| --- | --- | --- |
| `id` | `"memory"` | Context source id (block ids are `<id>.entry`, `<id>.catalog`). |
| `kind` | `noteRefKind` | Ref kind for notes (`MEMORY_REF_KIND`). |
| `changesTokens` | `400` | `memorySpaces`: most tokens, of all spaces together, that tell what others changed in notes the session read. Under the drift that recycles a session (`deriveContextBudget`). |

### `memoryResolver`: `memoryResolver`.

| Key | Default | What |
| --- | --- | --- |
| `id` | `"memory"` | Resolver id. |
| `kind` | `noteRefKind` | Ref kind it resolves. |

### `memoryCorpus`: `memoryCorpus`.

| Key | Default | What |
| --- | --- | --- |
| `source` | `"memory"` | Index source name of the notes. |

### `tools`: `memoryTools`, `stageTools`.

| Key | Default | What |
| --- | --- | --- |
| `prefix` | `"memory_"` | Tool name prefix. |
| `searchLimit` | `20` | The search tool's `limit` when the call gives none. |

### `memoryStore`: `createMemoryStore` (`MemoryStoreOptions`).

| Key | Default | What |
| --- | --- | --- |
| `id` | `"memory"` | Store id. |

### `fsStore`: `createFsStore` (`FsStoreOptions`).

| Key | Default | What |
| --- | --- | --- |
| `externalAuthor` | `"owner"` | Who external edits (files changed outside the store) are attributed to, when `external` does not say. |
| `history` | `{}` | `HistoryLimits`: how many versions, or days after they were replaced, to keep; none: everything. |

### `pgStore`: `createPgStore` (`PgStoreOptions`).

| Key | Default | What |
| --- | --- | --- |
| `prefix` | `"memory_"` | Table name prefix; several deployments share one database by prefix. |

### `sqliteStore`: `createSqliteStore` (`SqliteStoreOptions`).

| Key | Default | What |
| --- | --- | --- |
| `busyTimeoutMs` | `5000` | `PRAGMA busy_timeout` (ms): wait this long for another process's write lock. |

## @rien7/agent/oar: `oarDefaults`

### `adapter`: `oarAdapter` (`OarAdapterOptions`).

| Key | Default | What |
| --- | --- | --- |
| `serverName` | `"agent"` | The MCP server's name in sessions (runtimes prefix tools with it). |
| `bridgeEnv` | `"AGENT_MCP_AUTHORIZATION"` | The session environment variable a bridged server's `Authorization` goes in (`OarAdapterOptions.bridge`); `mcpBridge` reads it. |

### `driver`: `oarDriver` (`OarDriverOptions`).

| Key | Default | What |
| --- | --- | --- |
| `steerGraceMs` | `1_000` | After a turn that ended without a steer it was sent, how long the runtime has to begin a turn of its own for it before it counts as lost. |

### `surface`: `surfaceFromOar` (`SurfaceFromOarInput`), and `prefer` of `oarHost` and `oarAdapter`.

| Key | Default | What |
| --- | --- | --- |
| `prefer` | `"append"` | Preferred opening option; the other is used when this one is refused. |

### `host`: `oarHost` (`OarHostOptions`), and the driver's steers.

| Key | Default | What |
| --- | --- | --- |
| `imagesText` | `(paths: readonly string[]) => `(Images with this message, as files: ${paths.join(", ")})`` | After a message's text, its images as files, for a session that takes no images (`capabilities.images` false). |

### `composeInput`: `composeInput`.

| Key | Default | What |
| --- | --- | --- |
| `separator` | `"\n\n"` | Between the packed turn context and the user's text. |

## @rien7/agent/pi: `piDefaults`

### `userMessage`: `userMessage` (and prompts and steers through it).

| Key | Default | What |
| --- | --- | --- |
| `mediaTypes` | `{ ".png": "image/png", ".jpg": "image/jpeg", ".jpeg": "image/jpeg", ".gif": "image/gif", ".webp": "image/webp" } as R…` | An image's media type by its file's extension, when the image gives none. |
| `mediaType` | `"image/png"` | The media type of an image whose extension is not in `mediaTypes`. |

### `host`: `piHost`.

| Key | Default | What |
| --- | --- | --- |
| `onError` | `(error: unknown): void => console.error(error)` | Where a failure to save a transcript, or a repair of one, goes (the run goes on). |

## @rien7/agent/run: `runDefaults`

### `run`: `createRun` (`RunOptions`).

| Key | Default | What |
| --- | --- | --- |
| `watchdogMs` | `15 * 60_000` | A turn quiet this long is stopped as stalled. |
| `noticeMs` | `300` | New entries during a turn are told after this long, together. |
| `graceMs` | `3_000` | How long an abort may take before the session is replaced. |
| `tickMs` | `10 * 60_000` | An idle tick for the engine (cold recycles) this often; 0: none. |
| `recoverAttempts` | `2` | Sends of a committed turn after restarts before giving up. |
| `screenTimeoutMs` | `30_000` | A screen taking longer is aborted; what it decided by then counts. Longer than one judge call with its retries (`judgeDefaults.http.deadlineMs`). |
| `screenOnError` | `"skip"` | The verdict when the screen fails or times out (screened items are not addressed to the reader). |
| `screenContext` | `3` | Screened-out entries shown at the next turn. |
| `keepScreened` | `500` | Streams with screened-out entries not yet told that are remembered; the oldest are forgotten, untold. |
| `refusedFailures` | `["refused"]` | Turn failures that say the runtime refused the turn as it would be opened: its streams are parked, not woken for again (`RunOptions.refusedFailures`). |

### `wake`: `defaultWakePolicy` (`WakePolicy`, the run's `wake`).

| Key | Default | What |
| --- | --- | --- |
| `quietMs` | `2_000` | A person burst ends after this long quiet after its newest item. |
| `maxWaitMs` | `8_000` | A person burst ends at most this long after its oldest waiting item. |
| `autoPerHour` | `6` | Most auto wakes in an hour. |
| `agentPerMinute` | `Number.POSITIVE_INFINITY` | Most turns a minute driven by other agents' messages: no ceiling (the kit's `agentPeers` sets one). |
| `loopStrikes` | `3` | Wakes in a row with the reader's position unmoved before a stream is parked. |
| `focus` | `3` | Most streams per turn. |
| `screenWindowMs` | `30_000` | How long `screen` items gather before they are screened together. |

### `chat`: Chat mode (`RunOptions.chat`): the wake policy over `wake`, unless the run's `wake` says otherwise.

| Key | Default | What |
| --- | --- | --- |
| `quietMs` | `300` | A chat burst ends after this long quiet. |
| `maxWaitMs` | `2_000` | A chat burst ends at most this long after its oldest waiting message. |

### `retryTransient`: `retryTransient`.

| Key | Default | What |
| --- | --- | --- |
| `failures` | `["rate_limited", "overloaded", "provider", "runtime_exited"]` | Turn failures that pass, so the turn is resent. |
| `backoffMs` | `[30_000, 120_000]` | The wait before each resend; the last repeats. |
| `attempts` | `3` | Most sends of one turn, the first included. |

### `resendOverflow`: `resendOverflow`.

| Key | Default | What |
| --- | --- | --- |
| `failures` | `["input_too_large"]` | Turn failures that say the context was too large for the turn. |
| `times` | `1` | Most times one turn goes on in a new session. |

### `crew`: `createCrew` (`CrewOptions`).

| Key | Default | What |
| --- | --- | --- |
| `max` | `3` | Workers running at once; the rest queue. |
| `prefix` | `""` | Tool name prefix (`crewToolNames`). |

### `quote`: What goes with a brief or an instruction as written (`CrewOptions.quote`, `task_start` / `task_send` `from`).

| Key | Default | What |
| --- | --- | --- |
| `max` | `10` | Most entries; the newest are kept. |
| `maxChars` | `4_000` | Most characters of their text; the newest are kept, one too long alone is cut. |

### `timeline`: `Crew.timeline`.

| Key | Default | What |
| --- | --- | --- |
| `limit` | `50` | Items per page. |

### `taskClassify`: `taskClassify`.

| Key | Default | What |
| --- | --- | --- |
| `on` | `["question", "done", "failed", "cancelled"]` | What of a task wakes the lead now (`TaskNews`): its worker's reports; `cancelled`: someone else stopped it. Not here: `asked` and `answered` (a question people were asked), `instruction` (someone else told the worker something). |

## @rien7/agent/telemetry: `telemetryDefaults`

### `telemetry`: `createTelemetry` (`TelemetryOptions`).

| Key | Default | What |
| --- | --- | --- |
| `content` | `"none"` | What is kept besides facts: `none` (facts only), `masked` (masked inputs and one-line summaries), `full` (texts as blobs). |

### `kv`: `kvSink` and `memorySink` (`KvSinkOptions`).

| Key | Default | What |
| --- | --- | --- |
| `keep` | `200` | Traces kept; older ones are deleted. |
| `maxEvents` | `2000` | Events kept per trace; later spans and points are counted as dropped (the ends of spans kept are kept). |
| `segment` | `50` | Events per stored key: a write stores only the keys it changed. |

### `otlp`: `otlpSink` (`OtlpSinkOptions`), and `otlpExport` where it says so.

| Key | Default | What |
| --- | --- | --- |
| `service` | `"agent"` | `service.name` of the resource (`otlpExport` too). |
| `batch` | `128` | Spans per request (`otlpExport` too). |
| `intervalMs` | `5000` | Milliseconds a span waits for its batch at most; for `otlpExport`, from an event to the look at the store. |
| `openSpans` | `10_000` | Spans begun and not ended that are held; past it the oldest are let go. |

### `otlpExport`: `otlpExport` (`OtlpExportOptions`): what it does not share with `otlpSink`.

| Key | Default | What |
| --- | --- | --- |
| `name` | `"default"` | Its cursor is kept under `otlp/<name>`. |
| `timeoutMs` | `30_000` | Milliseconds a request may take before it counts as failed. |
| `retryMs` | `1000` | Milliseconds before a failed request is sent again; doubled with each failure in a row. |
| `retryMaxMs` | `300_000` | The longest wait between two tries, whatever the collector asks for. |

## @rien7/agent/tools: `toolDefaults`

### `tool`: `Tool` (`defineTool`, run by `invoke`).

| Key | Default | What |
| --- | --- | --- |
| `maxChars` | `24_000` | Most characters of text the model reads; over it the call fails `too_large` (`DEFAULT_MAX_CHARS`). |
| `timeoutMs` | `45_000` | A call taking longer fails `timeout`; under the shortest common MCP client timeout, 60 s (`DEFAULT_TIMEOUT_MS`). |

### `catalog`: `toolCatalog` (`CatalogOptions`).

| Key | Default | What |
| --- | --- | --- |
| `schemaBudget` | `16_000` | Characters of full schemas a search returns; with the hits' lines it stays under `tool.maxChars`. |
| `hits` | `25` | Most hits of a search. |
| `schemas` | `3` | Hits that come with their full schema. |
| `domainBudget` | `20_000` | Characters of what opening a domain returns; the schemas that do not fit are left out, never cut. |
| `prefix` | `""` | Prefix of the catalog's tool names. |

### `holdWidening`: `holdWidening`.

| Key | Default | What |
| --- | --- | --- |
| `reason` | (text, 62 characters) | Why a call that widens what the agent may do is held. |

### `summary`: `summary`.

| Key | Default | What |
| --- | --- | --- |
| `max` | `120` | Most characters of the one line. |

### `errorShape`: `errorShape`.

| Key | Default | What |
| --- | --- | --- |
| `max` | `160` | Most characters of the shape. |

### `fail`: `fail` and `ToolFailure`: `retry` by error code when the caller gives none.

| Key | Default | What |
| --- | --- | --- |
| `retry` | `{ invalid_input: "fix_input", not_found: "fix_input", denied: "never", held: "later", conflict: "fix_input", unavaila…` |  |
