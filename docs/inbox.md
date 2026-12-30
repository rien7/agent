# agent-inbox

`@rien7/agent/inbox`: what reaches a long-lived agent and what it says, as one record.

There is no separate inbox table and no separate outbox table. There are four kinds of fact:

| Fact | Table | Changes? |
| --- | --- | --- |
| Something was said or happened somewhere | `Stream`, `Entry` | Entries are append-only |
| A reader saw up to some point | `Cursor { seen, told, done }` | Only positions |
| A consumer handled up to some point | a consumer's `rev` | Only positions |
| An entry is some message in an outside chat | `ExternalRef`, `Delivery` | Sync progress |

The inbox is the list derived from positions. The outbox is the pending deliveries.

## Decisions

1. **Streams, shared.**
   - A stream is where things are said or happen: a direct chat, a group, a thread, or one object (a job, a rule, a reminder).
   - `kind` is the product's word.
   - The record is stored once. Every member reads it with its own cursor, so a group of agents needs no copies, and agents talk to each other by appending to a shared stream.
2. **Entries never change.**
   - Edits and retractions are entries of their own (`edit` / `retract` with a `target`).
   - Reading a span folds those whose target is inside the span (an edit replaces the text, and the attachments and data it carries). Otherwise the change is itself the new thing: a reader who saw the original learns that it changed.
3. **Positions, not flags.**
   - `seen` is how far content was given to the reader.
   - `told` is how far the reader was told that there is more.
   - `done` is where the reader marked the stream done, with why (`doneReason`: `no_reply` or `answered`) and the entry that answered (`doneAnswer`, in any stream) when it said so. A stream with `settle: "done"`, such as a reminder, stays in the inbox until marked done, and new activity brings it back.
   - Reading is contiguous (a page starts after `seen`), so one number per stream is enough. Fetching an entry by ref does not move it.
   - Positions move forward. The one exception is `unseen(reader, stream, from)`: content counted as given never got to the reader (a runtime dropped it), so the entries from `from` on are unread and untold again. What was read after them comes again with them, and what was marked done stays done. A read receipt that went out is not recalled.
4. **A wait lasts until it is answered or settled.**
   - `awaits(entry, stream, reader, replied?)` decides which entries expect the reader. It is replaceable. By default: a message that mentions you, one that replies to your own entry, or, mentioning nobody, one in a two-party stream (system members do not count). A reply to a system member's entry is for that member and whoever that entry mentions. An entry that says how it wakes (`wake`, below) expects every reader but its author, whatever its kind.
   - An entry waits while it is unread, and after that until the reader has posted a message in the stream after it, or marked the stream done up to it. Reading does not end a wait. A message taken back stops waiting.
   - It goes by position: whether the post really answered is not inferred. A post written without having read an entry does not end its wait: the writer may not know it is there.
   - An item says how many wait (`waiting`, `waitingSince`) and how many of them are unread (`waitingUnread`, `waitingUnreadSince`). Waking is about the unread ones: a wait that was read is no new reason to wake. A host's own `wake.classify` should therefore go by `waitingUnread`; `waiting` is for lists and reminders.
   - An entry can say how it wakes its readers, instead of by who wrote it: `append({ …, wake })` with `auto` (something happened that is to be handled now), `screen` (a screen decides) or `never` (it is there at the next look, and wakes nobody). These are the run's wake classes of the same names. It is kept with the entry (`Entry.wake`, and `wake` on what is read back), so it holds after a restart. An item counts the unread ones that wait by how (`waitingUnreadAs`), and the rest by who wrote them (`waitingUnreadPlainBy`); `waitingUnreadBy` counts them all, as before. The inbox does no scheduling with it: `defaultClassify` in the run reads these counts.
   - A wait is looked for among the last 200 entries read.
   - A reminder to answer belongs to the run loop, as a policy at turn end.
5. **The inbox is derived and ordered.**
   - `list(reader)` holds streams with something unread or waiting, or not yet done.
   - Order: waiting ones first, longest wait first; then the newest activity.
   - Each item has counts (what waits on you and which messages are unread, also by who wrote them: `waitingBy`, `messagesBy`), whether it mentions you, and a preview of the newest entry. A preview is not a read.
6. **Held is optimistic concurrency.**
   - An append carries the author's `seen` as its basis. When someone else spoke after it, nothing is written. The newer entries are given back, and they are now seen.
   - Events never hold.
   - `basis: null` speaks regardless.
   - `keep: true` leaves the entries it is held with unread: `seen` stays, and what is given back is what came after the basis. For an author that read the stream with `peek`, and speaks from the position of that page.
   - This is the same mechanism as a memory write's `base`.
7. **Idempotent both ways.**
   - Inbound, `(bridge, chat, externalId)` is taken once.
   - Outbound, an append's `key` is unique per stream: the same content returns the entry, other content is `conflict` (`InboxError.entry`: the entry that has the key). So a key also settles which of two writers was first, for events too, which `basis` does not hold. A read entry shows its `key`.
   - Entries carry ids, and the tools tell the model that an id already handled needs nothing more.
8. **Sync is one table in two directions.**
   - Inbound: a bridge calls `ingest` (through its port, below). The author a bridge reports is its platform's identity; `createInbox({ identify })` says which member that is, before anything else is done with it (`null`, or no hook: the identity itself is the member). Whom it names (`mentions`) is identified the same way; `mentionsSelf` says it names the bridge's own account (an @ of the bot), which mentions the port's `self`, the member that account speaks for. A stream with no title takes `chatName`, what the chat is called there; a later name does not replace it. `added` says the bridge's own account was just added to the chat by the author: an event, which the host's `route` may take to start the chat there, or not. An unbound chat goes to `route`, which may create its stream. The author becomes a member. The entry keeps the bridge it came through (`via`, a column of its own: an entry's `ExternalRef`s do not tell the chat it came from from those it was sent to), and the reader sees it with the author (`Ann via telegram`). Replies and edits are resolved through `ExternalRef`.
   - Outbound: an entry is said when appended. `sync` then sends it where `createInbox({ deliver })` says. Default (`defaultDeliver`): every binding but the one it came from, and events nowhere. `append(…, { deliver: [...] })` names the chats itself; `[]` keeps the entry in the record.
     - The hook gets `{ entry, stream, from, recent(limit) }` and returns bindings. It runs in the transaction that writes the entry, so an entry and where it goes are kept together or not at all: what it throws leaves nothing written, and what it may use is limited ("Inside a transaction" below; `recent` reads what was said before). Rules such as "answer where they last wrote" are the host's.
     - An edit or a retraction goes only to chats that have the message it changes.
     - What goes to one chat is:
       - split into parts at paragraph, line, sentence or space;
       - kept in order per chat;
       - resumed after the parts already sent;
       - backoff of 5 s, 30 s, 2 min, then 10 min, up to 8 attempts;
       - a `BridgeError` with `retryable: false` fails it at once.
     - Only what is due to the bridges given is taken, so one that is not connected does not hold up the others.
   - Read receipts out: `sync(bridges, { reader })` tells each bridge with `read` how far that member read, by the last message that came in through it. A stream can have several readers, so the host says whose reading the other side is told of; without `reader`, nobody's. How far was told is kept, so each is told once. A receipt that fails is tried again later, or let go when trying again is no use; it never holds up a message.
   - Edits and retractions use the bridge's ids. A bridge without `edit` or `retract` fails them `unsupported`.
9. **Membership is permission.** Only members read a stream or write to it.
10. **No scheduling here.** When to wake the agent (debounce, hourly caps, quiet hours, loop guards) belongs to the run loop. The inbox gives facts: `list`, and `appended` events with the readers now behind.

11. **The inbox has no approvals.** An approval or a question for a person is an ordinary entry by a system member, and the answer an ordinary reply (`@rien7/agent/kit` asks). Three general rules make that work:
    - a reply to a system member's entry is for that member and whoever the entry mentions (see `awaits`), so answering a card does not wake the other agents in the stream;
    - an edit replaces the target's `data` as well as its text, so a card can show it is closed;
    - `createInbox({ actions })` turns an entry into quick replies (`OutPart.actions`), shown as buttons where the bridge has them. Pressing one sends its label as a reply. The text must read without them, and an edit sends `[]` to take them away.

12. **The record is its own change log.**
    - Every entry has a `rev`: its place in the whole inbox, in commit order. A writer takes the next rev inside its transaction and holds it until commit (one counter row, locked), so a reader of the log never sees rev n + 1 while rev n can still appear. The price is that writers to different streams commit one at a time; an entry is a small row, so this is not where an agent's time goes.
    - `changes({ after, limit })` reads the log; `head()` gives the last rev. It is the host's view of everything, not a reader's: there is no membership check.
    - Two ways to follow it:

      | | `on(listener)` | `consume(name, handler)` |
      | --- | --- | --- |
      | Delivery | at most once, live | at least once, in rev order |
      | After a restart | what came meanwhile is gone | read from the position kept under `name` |
      | Other processes | with `createInbox({ pollMs })` | always (it polls, `everyMs`) |
      | For | waking, notices, status (the next read finds the truth anyway) | acting on an entry exactly when it arrives (answers to asks) |

    - A consumer's position moves after its handler returns, one entry at a time. A handler that throws is retried at the next poll, and after `maxFailures` (default 5) in a row the entry is skipped and reported (`onError`). Handlers must be idempotent: a crash between the handler and the position replays one entry.
    - A new name starts at `head` (only what comes next) unless `from: "start"`.
    - Several processes on one record (one SQLite file, one Postgres database) each write safely already (the stream lock, the rev row). With `pollMs` each process hears what the others wrote, with the readers then behind computed when it reads.
    - **Not here: who runs which agent.** Two processes consuming one name both get every entry, and two runs of one agent both answer. Deciding that only one process runs an agent (a lease) depends on how agents are placed on machines, so it is designed with that placement, not guessed here.

13. **A record can forget, and only when its host says so.**
    - For an agent the record is the truth and keeps everything. For a program that only passes messages on, what has arrived should not stay. The package does not know which it is or when something has arrived, so it forgets nothing by itself: it has the steps, and the host the policy.
    - **Three steps, each with less left:**

      | | What goes | What stays |
      | --- | --- | --- |
      | `wipe(stream, seq)` | what the entry says: text, attachments, refs, data | its place (seq, rev), ids, author, outside ids, deliveries, and `Entry.wiped { at, hash }` |
      | `purge({ wipedBefore })` | entries wiped before then, with their outside ids and deliveries | that its seq and rev are never given again |
      | `removeStream(id)` | the stream and all in it | |

    - **Entries still never change what they say** (decision 2): a wiped one says nothing, and says that it does. It is a mark of its own and not an empty text, which is something one can say.
    - **A wiped entry is still that entry.**
      - It comes by in `changes` and `consume`, marked, so a reader's place moves past it. Leaving it out would hold a reader at the entry before for good when nothing follows. `serveBridge` sends nothing for it but the place.
      - What is sent again is still taken once (decision 7). `ingest` says whether it is the same (`duplicate`, `same`), and an `append` with its key is the entry or `conflict`, by `hash`: the text only, as the attachments are not known any more. The hash is with the entry's id, so equal texts do not show as equal; a short text can still be guessed.
      - It can be answered, changed and taken back. Read with a change that is still here, it says what the change says.
      - Positions and counts do not move: it is unread for whoever had not read it.
    - **What the code holds to, whatever the host does:**
      - an entry still to be sent somewhere (a pending delivery) is not wiped; `wipe` says `false`;
      - a wiped entry that an unwiped one changes is not purged, or a reader who comes late would get a change of nothing;
      - a delivery settled while it is being sent (`unbind`, `removeStream`) is not put back by that send. If all of it did get there, it counts as sent.
    - **What to go by:** `kept({ after?, limit? })` gives the entries not wiped, in rev order, each with its deliveries, and `position(name)` how far a consumer is. Whether whoever got it has it (its own cursor, a receipt) is the host's to know.
    - **Files of attachments** are the host's, and deleting them races with a new entry that names one. `unattached(uris, use)` hands `use` those that no kept entry has, while no entry can be written (the rev row is held, as a writer holds it), so what `use` deletes cannot be named in between. `use` must be quick, and it runs in the transaction ("Inside a transaction" below). It reads every kept entry, which is right for a record that forgets.
    - **`unbind(bridge, reason)`:** a bridge that is gone for good is taken out of every stream, and what was still to go through it fails with `reason` (`sync_failed` for each). Otherwise those deliveries stay pending, and their entries are never wiped.
    - **`firstRev`** (every store): the first rev of a record that has no entries. A reader keeps its place as a rev (decision 12). A record made anew in the place of a lost one would start at 1, and a reader with an old place would skip everything up to it. Starting at the time in milliseconds puts it past any old place. A used record ignores it.
    - Databases from before get two columns when opened (SQLite and Postgres). Versions before this can still open them; they see a wiped entry as an empty one.

14. **What stands open is found without reading the history.**
    - A host asks "which entries still wait for something", and the newest page does not know: one can wait behind any number of others. What waits is a rule over the record, and the rule is not the inbox's: `marked(rule, of)` takes it, `{ name, may(entry), has({ entry, replies }) }`.
    - The store keeps, under `set:<name>`, only which entries are in the set (stream and seq). Nothing of what they say is copied: each is read from the record when asked for, and by the rule again. So the set can be thrown away and made again, and a wiped entry is in none.
    - It is brought up to date when asked for, from the change log and its place there (`mark:<name>`, which no consumer may be called), in one transaction with that place. So it does not matter who wrote, in which process or version, and writing costs nothing more. An entry is looked at again when it is changed or answered, so a rule goes by the entry and its replies: not by who is in the stream, and no clock.
    - Forgetting writes nothing in the log. So `wipe` and `purge` note for each set what the forgotten entry answered or changed (rows of `mark` under `mark:<name>`), and the next call for that set looks at all of it, whichever streams it asks for. Nobody knows whether a set is still asked for: a rule that changed has another name. So one with more than 500 waiting is let go, place and all, and made anew if it is asked for.
    - The first call for a name goes through the whole record, a page a transaction. `may`, by the entry as it was written, passes over most of it without a query, and `has` is asked only of what `may` said yes to. What a wiped entry was written as is gone: where a later change still says something, `may` is asked with that, else it is in no set.
    - `about(stream, seq)` is one entry with the replies to it, by an index: an answer that came a thousand entries later is found as one that came next. An edit or a retraction is part of what it changes, and has none of its own (null).

Notifying people (push, mutes, quiet hours, collapse) is not a bridge. A bridge keeps a conversation faithfully; a notifier interrupts as little as it can. People are readers with cursors too, so whether they have already seen an entry is a fact of the record.

## API

```ts
const inbox = createInbox({ store, awaits?, identify?, route?, deliver?, actions?, now?, id?, backoff?, maxAttempts?, pollMs? })

inbox.saveStream(stream) / stream(id)
inbox.ingest({ bridge, chat, thread?, externalId, author, kind?, body, at?, mentions?, mentionsSelf?, chatName?, added?, replyTo?, target? })
inbox.append(stream, { author, kind?, body, mentions?, replyTo?, target?, key? }, { basis?, keep?, deliver? })
inbox.get(id) / history(stream, { after?, before?, limit })   // the stream view, edits folded
inbox.about(stream, seq)                                      // { entry, replies } as they read now, wherever they are; or null
inbox.marked(rule, { stream } | { member })                   // the entries a rule is for, however old (decision 14)
inbox.list(reader)                                            // the inbox view
inbox.read(reader, stream, { limit?, maxChars?, peek? })      // a page after `seen`
inbox.earlier(reader, stream, { before?, limit?, maxChars? }) // a page back from `seen`; moves nothing
inbox.seen / tell(reader, stream, upTo) / cursor(reader, stream)
inbox.unseen(reader, stream, from)                            // take a `seen` back: that content never got there
inbox.done(reader, stream, { through?, reason?, answer? })
inbox.sync(bridges, { limit?, reader? })
inbox.port(bridge, { kv, secrets?, identify?, route?, self? })       // what a bridge's `connect` gets: { ingest, read, status, kv, secrets? }
inbox.bound({ bridge, chat, thread? })                        // the stream of an outside chat, or null
inbox.find({ bridge, chat, externalId }) / refs(stream, seq)  // an entry by its outside id; an entry's outside ids
inbox.on(listener)   // appended { entry, stream, behind } | seen { reader, stream, seen } | status | synced | sync_failed
inbox.changes({ after?, limit? }) / head()                    // the change log: { entries, through }
inbox.consume(name, handler, { from?, everyMs?, maxFailures?, onError? })  // { ready, close }
inbox.position(name)                                          // how far a consumer is, or null

// forgetting (decision 13)
inbox.kept({ after?, limit? })                                // what is not wiped: { entry, deliveries }[]
inbox.wipe(stream, seq)                                       // false: not there, or still to be sent
inbox.purge({ wipedBefore })                                  // how many went
inbox.removeStream(id) / unbind(bridge, reason)
inbox.unattached(uris, use)                                   // use(free): no kept entry has these
```

- **Stores:** `createMemoryStore()`, `createSqliteStore({ db })` (`bun:sqlite` or `node:sqlite`) and `createPgStore({ client })` (PGlite, node-postgres, Bun.sql), each also with `firstRev` (decision 13). Its SQLite transactions await between statements, so other stores on the same connection wait for them (`sqlTransaction`, "Persistence" in `kit.md`). Every rule lives above the store port, and every backend passes `storeContract` (`/testkit`).
- **Inside a transaction:** `deliver`, `unattached`'s `use`, `awaits`, and anything given to a store's own `transaction` run inside an inbox transaction.
  - **May use:** what it is given (`recent`, `free`, the `tx`), files, the network, and stores in another database. What is done there is not rolled back with the inbox, and the inbox waits as long as it takes. A second connection to the same SQLite file can read, but a write there finds the file locked and fails after the busy timeout.
  - **May not use, on SQLite:** any store on the inbox's connection, to read or to write: this inbox or another, `sqliteKv`, an index, memory. The call rejects at once with `SqlError` `nested` (`@rien7/agent/index`) and does nothing. Not caught, that rolls the inbox transaction back, and the inbox call rejects with it. A store created there throws `transaction_open`.
  - **May not use, on the memory and Postgres stores:** the inbox. This is not detected, and it can wait forever.
  - **May not wait for** a call on the same connection that code outside made, itself or through another connection's queue. That call waits for the transaction, and this is not detected.
  - Do such work before the inbox call or after it returns, or in a `consume` handler, which runs outside transactions. A call started inside and not awaited is refused too, while the transaction is open.
- **Tools** (`@rien7/agent/tools`): `inboxTools(inbox, { prefix?, files? })` gives `inbox_check`, `inbox_read`, `message_post` and `inbox_done`, with scope `{ reader, stream?, turn?, run? }`. With `files.attach`, `message_post` takes `files`. With `files.open`, `attachment_open` gives an entry's files as local paths. Both are told what the call is for (`FileUse`: the inbox, the stream, the entry, the run), and `findAttachment` looks for one in the newest entries of the reader's streams.
  - The scope's stream is the default target.
  - `inbox_read({ before })` pages back through history (newest that fit, oldest first) and marks nothing read.
  - Entries are shown one per line (`entryLine`, a chat's `inboxText().chat`): every line of an entry's text after the first is indented (`entryText`), and names, titles and previews stay on one line (`oneLine`). A line at the margin is always the start of an entry, so what someone writes cannot pass for another entry, author or time.
  - `inboxText(prefix)` gives what hosts say about the inbox (a turn's text, the reminder, notices, "more" lines) naming the tools under the same prefix; `inboxToolNames(prefix)` gives the names.
  - Messages by other agents are marked as such, and what shows them (a page, the context, a chat's text) ends with `fromAgents()`: replying is optional. Pass the replaced text as `text`; an empty one says nothing.
  - `inbox_done({ target, through?, reason?, answer? })` marks done up to an entry, and keeps why.
  - `message_post({ answers })` names entries of other streams the post answers. The post keeps them (`data.answers`), and the record concludes nothing from it. `inboxTools({ answered })` is told; `settleAnswered(inbox)` marks those streams done up to them, which the kit does by default.
  - A view shows an edited entry as it reads now, under its author. When somebody else edited it last, `editedBy` says who: any member can.
  - A held post fails `held`, with the newer entries and a proposal id to `resend`.
  - A post within a turn is keyed by turn, stream and text.
  - `inboxTools({ carry })` gives what goes with the unread entries a read shows (`Carry`: entries in, `{ key, text }[]` out), after the page. History paged back to has nothing with it.
- **Context** (`@rien7/agent/context`): `inboxSource({ inbox, reader, focus, inline?, recent?, carry?, text? })` puts each focused stream's unread entries in full, then one line per other inbox item. It reads only. `commit(conversation)` marks what it showed as seen once the turn has started, and returns those unread entries as `ReadSpan { stream, from, to }`s (the run's `read`).
  - Before a focused stream's unread entries, its last `recent` (default 6) entries already read go out as a `once` block keyed by the stream. A new session, or a compaction that voids what the context held, sends them again; otherwise they go once. This is how a recycled agent still knows what "the second one" refers to, without the model having to notice it is missing context.
  - `inline` streams carry their unread entries in the turn's own text (a chat, `inboxText().chat(entries)`): no unread block for them. Instead one stable block says, once per session, how they are answered: the reader's own output text reaches nobody, only what it posts does (`inboxText().inline(streams)`; empty: no block, as for a crew's worker, which answers with its report). The run says it again in a line after each turn's messages (`inboxText().answer()`).
  - `carry` gives what goes with the unread entries shown: one `once` block each, sent in full (`whole`). `inline` streams have theirs from the run (`carry` of `createRun`).
  - Farther back: `inbox_read({ before })` for one stream, recall (`context_search` / `context_read` over `inboxArchive`) across streams.
- **Recall:** `inboxArchive(inbox, { reader, streams })` is a `ConversationArchive` over the record, with refs `inbox:entry/<id>`.
- **Bridges** (`/bridges`; the design is in `bridges.md`):
  - `Bridge { id, limits, send, edit?, retract?, read?, typing?, typingMs?, open?, connect? }`, `OutPart { text, attachments?, actions?, replyTo? }`, `BridgeError` and `splitText`. Every optional member is a capability: absent, the bridge does not have it. `typing` shows for a while and goes away by itself (`typingMs`: how long, if the bridge says); whoever says it says it again. The kit does, during turns.
  - `connect(port, signal)` runs the inbound side until `signal` aborts, on the port it is given (`inbox.port(bridge.id, { kv, secrets? })`):
    - `ingest` is `inbox.ingest` with the bridge's id filled in. A bridge catches up from its own place (`kv`) after a restart, and reading back too far adds nothing.
    - `read(target, externalId, by)` moves the `seen` of the member `by` is (`identify`) to the message's entry; any part of a longer entry counts for the entry. Someone who is not a member moves nothing. A receipt that comes before the send has stored the message's id is kept in memory until it has.
    - `status(target, "working" | "idle" | "gone")` is a `status` event with the bound stream. It is never recorded.
  - `runBridges({ inbox, bridges, kv, secrets?, identify?, route?, self?, reconnectMs?, closeMs?, onError?, onLink? })` gives `{ links, retry, close }`. It keeps each bridge with `connect` connected, for anything that has an inbox: an agent (the kit does it), a relay, a host with only a record.
    - `kv(bridge)` is each bridge's own place, the caller's to keep. `secrets(bridge)` is where its tokens go, by the host's means for secrets; without it a bridge has them in memory only, and never in `kv`.
    - A bridge whose `connect` ended is connected again after 1 s, 5 s, 30 s, then every minute. A `status` it had reported is `idle` from then.
    - **`links()` says how each stands**, so that "it cannot be reached" is told from "nobody wrote": `{ bridge, state, since }`, where `state` is `connecting`, `connected`, `down` or `idle` (it has no account). While it fails there are also `downSince` (the first failure, however often it was tried since), `failures`, `error` (token-masked), and `retryAt` when it is `down`. `onLink` hears each change. `retry(bridge)` tries one that is `down` again at once.
      - Only the bridge knows when the platform answered, so it says so on its port: `port.link("connected")`. One that never does is `connected` from the first thing it brings in.
      - It is what is so now. Nothing of it is kept.
    - `identify` and `route` are asked before the inbox's own, for what comes through these bridges only; `null` leaves it to those.
    - It sends nothing: that is `inbox.sync`, when the host wants it.
  - `bridgeContract` in `/testkit`: a fixture drives the other side (`other.say`, `read?`, `wasRead?`, `status?`), and a bridge with `connect` must bring each message in once across a dropped connection.
  - `scriptedBridge` in `/testing`, with `open`, `connect`, `read` and `typing` as options, and `say`, `receipt`, `status` to play the other side. `receipt` is the other side reading what we sent; the bridge's own `read` is us telling it what we read (`receipts` lists those).
  - A database from before (a `channel` column, or no `via`) is migrated in place when it is opened (SQLite and Postgres). What readers had read by then is marked done, so that old messages do not all come back as waiting. Versions before it cannot open it afterwards.

  Adapters for particular platforms are their own packages.
