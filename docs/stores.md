# Stores

What an agent keeps, for the host that has to back it up, move it, clean it or show it: who writes each thing, what goes when it is deleted, and what a restart does to work that was under way. How each part uses its store is in that part's own document; how the key-value table behaves is in `kit.md`, "Persistence".

## The short of it

- **Two things cannot be made again: the inbox and the memory notes.** Everything else is derived from them, or is a place in something, or is history. Back those two up first. Lasting grants, contacts made while running, and reminders come next: nothing breaks without them, but a person has to say them again.
- **`run/` and `ctx/` go together.** To make an agent begin anew, delete both or neither. An interrupted turn is sent again as what it was about; the chat messages it had read are in its session. With `ctx/` gone and `run/` left, a new session gets the resend without them.
- **Stop the agent first.** A running one holds what it read in memory and writes it back.
- **Without `store`, the kit keeps all of its own in memory**, and a restart is a first start: only the inbox, the notes and what the runtime keeps by itself are left.
- **Nothing here is encrypted, except `sealedSecrets`.** Conversations, notes, transcripts and tool results are plain. Telemetry and the journal are scrubbed of what looks like a token as they are written (`telemetry.md`); the rest is kept as it was said.

## Where things are

| Store | Given as | Rebuilt after deletion? |
| --- | --- | --- |
| The inbox | `createInbox({ store })`: tables `inbox_*` | **No.** It is the record |
| Memory notes | `openMemory({ store })` over SQLite or Postgres (`memory_*`), or a directory | **No** |
| The kit's table | `createAgent({ store })`: `sqliteKv` / `pgKv`, table `kit_kv` | In part, by key: below |
| Approvals | `inboxApprove({ store })`, the host's own prefix | In part: below |
| Secrets | `createAgent({ secrets })` | No. What was in it must be given or sent again |
| Logins and trust of MCP servers | `CredentialStore`, `TrustStore` | A person logs in or approves again |
| The index | `idx_*` tables | **Yes**, from the inbox and the notes |
| Telemetry | its sinks | No, and nothing reads it but people |
| The runtime's sessions | pi: the adapter's `store`. Other runtimes: their own files, not these packages' | A new session, opened with the trace |

One SQLite file can hold the inbox, the kit's table, the notes and the index. Copy it with SQLite's own backup, not as a file while something writes to it.

## The inbox

Tables, by the prefix `inbox_`: `stream`, `member`, `binding`, `entry`, `rev`, `consumer`, `external`, `delivery`, `cursor`, `mark`. Written by the inbox only, for everyone: the agent's posts, people's messages through bridges, the asks, the crew's tasks.

- **Nothing is removed by itself.** Forgetting is the host's: `wipe` empties an entry and keeps its place, `purge` drops what was wiped, `removeStream` a whole stream (`inbox.md`).
- Rows are not to be deleted by hand. `external` is why a message is taken once: without it, what a bridge reads back comes in again. `cursor` is what each member has read: without it, everything is unread.
- `consumer` is the place of each thing that follows the record: `approvals/<member>`, `asks/<agent>`, `crew/<lead>`, and one per watched reader. A consumer whose row is gone starts at the end, so what happened in between is passed over.
- `mark` holds which entries are in a set (`inbox.marked`), under `set:<set>`, and `mark:<set>` in `consumer` how far that is; rows of `mark` under `mark:<set>` wait to be looked at again. All are derived: with all of them gone, the next call makes them again from the record. Not some without the others.

**After a restart**
- A delivery that was waiting is tried again at the next `sync`, with its count of attempts. One sent in part goes on at the first part that has no outside id.
- If the process died after the platform took a part and before its id was stored, the part is sent again. Its `key` is the same, so a platform that goes by it takes it once; others show it twice.
- A consumer hears again what it was busy with: at least once, never exactly once.

## The kit's table

One row per key. Names in a key are escaped (`%`, `/`, `|`). `<agent>` is the agent's member id; a worker has its own (`worker:<task>`) in the same table.

| Keys | Written by | Deleted, it means | Bounds |
| --- | --- | --- | --- |
| `run/<agent>` | the run, at each step of a turn | an interrupted turn is not sent again; a follow-up that was due and the news of lost background work are gone. What is unread still wakes it | one record |
| `runs/<agent>/<run>` | another run of the agent (`kit.md`, "Several runs"), as `run/<agent>` | the same, for that run. Without `store` it is `<run>` in what `kv` gives for `<agent>/runs` | one record per run |
| `ctx/<conversation>/context/…` | the context engine | a new session, without summary or hand-over from the last | the newest messages' records; grows with conversations, not with turns |
| `kv/<agent>/receipts/turn` | the kit, at each write of a turn | a turn that is sent again may do its writes twice | the turn's |
| `kv/<agent>/runs/<run>/receipts/turn` | the kit, at each write of a turn of that run | as `receipts/turn` | the turn's |
| `kv/<agent>/runs/<run>/told/…` | the kit: how far that run was told of what the agent wrote in its streams from another | it is told some of it again | one per stream |
| `kv/<agent>/runs/<run>/<plugin>/…` | a plugin, what it keeps for that run (`memory()`: `memory/spaces`, what was told of which notes) | by the plugin; for `memory()`, changes of notes it read are not told | the plugin's |
| `kv/<agent>/reminders/reminders/<id>` | `reminders()` | the reminder never fires | the agent's own |
| `kv/<agent>/watches/watches/<id>` | `watches()` | the watch is never looked at | the agent's own, and the host's |
| `kv/<agent>/<plugin>/jobs/<tool>/running` | an async tool | the agent is never told that the job was interrupted | what is running |
| `kv/<agent>/contacts/book/<name>` | `contacts()`, for those added while it runs | they are strangers again. Those the host configured are not here | one per contact |
| `kv/<agent>/contacts/opened/<name>` | `contacts()` | chats opened with them are found by their stream only | `kitDefaults.contacts.opened` |
| `kv/<agent>/agent-peers/state/<peer>` | `agentPeers()` | the count of turns with that agent starts again | one per peer |
| `kv/<agent>/journal/index`, `turn/<id>`, `screens` | `journal()` | history a person could look at; nothing goes by it | `kitDefaults.journal` |
| `kv/<agent>/memory/upkeep/lastHint` | `memory()` | upkeep may be hinted at once more | one |
| `kv/<agent>/<plugin>/mcp/<hash>` | the MCP connections | the next start connects at once, instead of when a tool is first called | one per server |
| `kv/<agent>/bridge/<id>/…` | that bridge | see below | |

`contextStore`, `runStore` and `kv` put a part elsewhere. The conversation is `agent:<id>` unless named, `<the main one's>/run/<run>` for another run, and `task:<id>` for a worker.

**Forgetting a run.** `agent.forgetRun(id)` closes it and deletes its record, its context, its receipts, what it was told, what the plugins that are installed keep for it, and its own stream (`run:<agent>/<run>` in the inbox). What it had asked people is closed, and its held calls are dropped from the approvals' store. Not deleted: a context in a `contextStore` of the host's own, its other streams, its notes, the reminders and tasks it began, lasting grants to it (`revoke`), and what the runtime keeps of its sessions. A run is not forgotten by itself, also when `spec` no longer knows it. A `conversation` of the host's own is found by asking `spec`, so forget it before `spec` answers null.

**A bridge's place.** What is read twice is taken in once, so a lost place costs reading, not duplicates.
- Telegram: `place` (the update offset, good for a day; Telegram itself keeps what was not confirmed for as long), `together` (which messages were sent as one).
- WeChat: `place` (a cursor). The token its answers need is in the secrets.
- A client of the bridge protocol: `after`. Without it the events are asked for from the beginning.

**A crew's tasks are not here.** They are streams of the inbox, `task-<id>`. What a worker kept under its own id (`run/`, `ctx/`, `kv/`, pi's session) stays when its task is done: nothing deletes it. A host that wants it gone deletes the keys of `worker:<task>` and `task:<task>` once the task ended.

## Beside the kit's table

- **Approvals** (`inboxApprove({ store })`):

  | Keys | Deleted, it means |
  | --- | --- |
  | `always\|…` | the person is asked again |
  | `revoked\|…` | an "always" that was answered long ago and taken back could count again if its answer is read once more |
  | `held\|…`, `offer\|…` | the call is asked about again |
  | `apply\|…` | a call that was allowed does not run on its answer |
  | `applied\|<ask>\|turn` | **never on its own**: a call that had begun can be run a second time |

- **pi's sessions** (`piAdapter({ store })`): `pi/session/<id>` is a whole transcript, `pi/latest/<conversation>` which one is current. They come after whatever prefix the host's store adds.
- **Secrets** (`createAgent({ secrets })`): `<agent>/bridge/<id>/<key>`. With `sealedSecrets` they are unreadable without the key, and a wrong key throws instead of reading as absent.
- **Memory**: `memory_doc` (notes as they are), `memory_revision` (each earlier version, not pruned), `memory_seq`, `memory_line_meta` (when a line was last seen), `memory_state` (upkeep's place), `memory_cleared` (the highest version before a `clear`), all by `space`. As a directory: the notes as files, with `index.json`, `history/`, `state/` and `line-meta.json` beside them. Without the history, notes stay and cannot be taken back.
- **The index**: `idx_*`. Safe to delete at any time; the next sync fills it.
- **Telemetry**: `kvSink` has `index`, `trace/<id>`, `trace/<id>/<n>` and is bounded; a `fileSink` and `dirBlobs` grow until the host trims them. `otlp/<name>` is how far an exporter came: without it everything kept is sent again.

## What a restart does to what was under way

| Under way | After the start |
| --- | --- |
| A turn that was being prepared (`starting`) | dropped; what it was for is still unread, and wakes the agent |
| A turn the runtime had | sent once more under the same id (`reason: "recover"`). One that was sent `runDefaults.run.recoverAttempts` times is given up (`gave_up`) |
| A turn the runtime began by itself | dropped |
| A turn that was due (a resend after an error, a follow-up) | due as before |
| Writes that turn had done | not done again: its receipts answer for them |
| A tool call without a result | not known. pi is told "outcome unknown"; the model decides |
| Another run of the agent | opened again when it had a turn under way or due, or has something unread; its turn goes on as above. Else it stays closed |
| The runtime's background tasks | `lost`, and the agent is told |
| An async tool's job | not resumed; `interrupted` is written where its result would have gone |
| The crew's unfinished tasks | taken up again, a few at once; a worker resumes its own session if it can |
| A reminder that came due meanwhile | fires at once. If the process died between its message and its removal, it fires twice |
| An ask of a tool call | still open. An answer given meanwhile is acted on at the start |
| An ask of the runtime (it waited in memory) | closed; the resent turn asks again |
| The runtime's session | resumed if the runtime still has it, or else a new one that opens with the trace |
| A bridge | connected again from its place; `links()` begins at `connecting` |
| Spans of telemetry, turns of the journal | read as `abandoned` unless they are still running: nobody will end them. A turn that is sent again takes its journal record over |

`close()` is not a crash, and the turn under way is still kept to be sent again. `close({ forget: true })` drops it: for an agent that is done.

## Not established

- Several processes running one agent at once: the inbox and the key-value table are safe to share, but nothing here makes one of them the agent's only run. The host sees to that.
- Two agents that share one index: entries are kept by source name, so each would take the other's for its own. Give each its own database.
