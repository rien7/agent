# Memory and context: design

Status: in progress. Decisions below are agreed; open items are marked.

## Problem

An LLM agent's context is finite and gets lost (sessions end, compact, switch models). Anything that must survive lives outside the context and is read back. Models write unreliable notes, and there is more than one writer (the agent on several hosts, the owner, background upkeep). So a notes system is storage **plus** provenance, upkeep and a budgeted way back into context.

## Decisions

1. **Notes are free Markdown.** No mandated in-text format: no source citations, no `confirmed:` lines, no log lines. The only conventions are an entry note (`MEMORY.md`, highlights the agent curates) and a `notes/` directory. Measured on a production agent, models followed in-text formats poorly (37% of lines cited a source; a structured log file was 15/18 free text; self-reported upkeep stats did not match the diffs), and the rules cost ~2.8k characters of system prompt plus ~430 per turn.
2. **Metadata is kept by the system**, per line, beside the text (`LineMeta`): origin (which turn or job wrote it, on whose behalf), author, `derivedFrom`, event-time anchors (when the source message was sent, not when the note was saved), `confirmedAt`, verdict. It comes from the attribution every write carries, diffed by line identity.
3. **Line identity** is the hash of normalised text (list markers, heading marks, emphasis, punctuation and whitespace removed). Whole-file rewrites and moves keep identities; a new line similar to a removed one records `derivedFrom`.
4. **The agent edits freely**, through either access mode: a **file view** (the memory materialised as a directory, edited with the runtime's own file tools, captured at turn end) or a **tool view** (`memory_list/read/write/edit/delete/search`, `edit` being exact string replacement). Both go through one `apply`. Code guards the failure modes instead of prompt rules:
   - one write removing more than **30%** of content characters (moves and edits excluded) is held, except in notes the host names (`GuardPolicy.massDeleteExempt: ["notes/x.md"]`), which may be written over or deleted whole. The rest is measured as if those were not there: a large one makes no room for deletions in the others, and moving a line into one is deleting it. Nothing else is lifted for them. A person's own write (`Attribution.kind: "owner"`) is not measured at all: the limit is there for automation that goes wrong. A turn, a job or the system is, also when it writes on a person's behalf (`author: "owner"`);
   - **a line a person wrote stays as they wrote it**: a write by anyone else (a turn, a job, the system) that rewords it, strikes it out, removes it, or takes it out of the note they wrote it in is refused, with the lines named (`owner_lines`; the tools fail `denied`). Only a write that is itself a person's (`Attribution.kind: "owner"`) may, so an agent that wants one changed asks, and the host makes the change in the person's name. It goes by who wrote the line, not where it is; order, list markers and indentation may change. `LineMeta.notes` has the notes a person wrote it in: a copy an agent made elsewhere is the agent's to remove. A person's line they took out themselves and an agent puts back is the agent's; and what a person puts in a note is theirs there, also where the same text is or was an agent's. In notes the host names (`GuardPolicy.ownerLinesExempt`) other writers may change them too, and a copy there does not stand for the line elsewhere. A note that anyone may replace whole is in both lists;
   - only keys of the layout (entry note, `notes/**.md`), file count and size quotas.
   Upkeep jobs run on a staged copy: verify + guard, then one commit, else nothing lands.
5. **References** are `domain:noun/id`, or **short** `alias:<last 10 hex digits of the UUID>` written as Markdown links `[label](m:2d3e4f5a6b)`. Short refs resolve only inside a host-chosen scope and are rejected when ambiguous. Bare short refs are not recognised. Writing references is optional; the system reads them for backlinks and as extra evidence.
6. **Structure stays out of everyday context.** Per-line metadata is never injected; only aggregated health findings are. The only structured exchange with the model is an upkeep job's report, which addresses lines by job-local handles (`L1…Ln`) and is optional (an unparsable report means "nothing confirmed").
7. **One source of truth.** Retrieval indexes (FTS, vectors) are derived and rebuildable; nothing writes facts anywhere but the notes.

## Packages

```
@rien7/agent/context   core: refs, token estimate (done); blocks + delivery (stable | turn | once), pack,
                 handoff brief schema; shell: per-session delivery ledger; references registry; recall
@rien7/agent/memory    core (done): lines, lineage, links, guard, catalog, budget, health,
                 upkeep (plan / verify / advance with applied | nothing | failed), schedule decide;
                 stores + MemorySpace + tool/file views (done); ContextSource binding (next)
                       (replica is the file view: createFileView over any MemoryStore)
@rien7/agent/index     SearchIndex contract + memory / SQLite FTS5 backends + syncIndex + testkit (done);
                       memoryCorpus (in agent-memory) indexes notes; conversation corpus (with context)
```

## Storage

`MemoryStore` is a provider-independent contract in the spirit of oar: documents with versions, compare-and-swap writes that carry an attribution, soft deletion. Capabilities are expressed by presence (`commit`, `revision`, `clear`, `history`, `changes`, `search`, `meta`, `state`); callers read the member, never the backend's name. Revisions are the record stream; blame, line metadata and the catalog are projections over it. Every backend passes `@rien7/agent/memory/testkit`.

| Backend | commit and revision | history | changes | search | meta | state |
| --- | --- | --- | --- | --- | --- | --- |
| `createMemoryStore` | yes | yes | yes | yes | yes | yes |
| `createSqliteStore` (bun:sqlite or node:sqlite, injected) | yes (transaction) | yes | yes (seq cursor) | yes | yes | yes |
| `createPgStore` (PGlite, node-postgres via `fromNodePg`, Bun.sql via `fromBunSql`) | yes (transaction; writers of a space serialised by a row lock) | yes | yes (seq cursor, one snapshot) | yes | yes | yes |
| `createFsStore` (`/fs`: files + state dir; external edits become revisions) | yes, except in a crash (a failed one is undone; a crash can leave some of its documents written) | yes (all of it, or `history: { versions, days }`) | no | no | yes | yes |

A write may say when its content was written (`WriteOp.at`), so an import keeps its times on every backend: the revision's `at` and the document's `updatedAt`. Versions still count writes.

What `createFsStore` keeps beside the files:

- **History per key**, in a file named by the encoded key; one too long for a file name is cut and gets a hash, and each revision names its key in full. A key that could be no file itself is rejected.
- **Limits** (`history`, default: everything): the newest `versions`, and `days` after a revision was *replaced*, so an old note deleted today can still be read. The newest revision always stays. Applied at each write of a document and once a day to all.
- **A crash** leaves each file whole: its content is synced before it takes its name, and the directory after (best effort: not every system can). A line of history that cannot be read (a torn write of an earlier version, a damaged disk) is skipped and told once to `onProblem({ key, path, line, reason })`, and the document's other revisions stay readable. It stays in the file, unless `history` has limits: the next write that trims the file leaves it out.
- **External edits** are attributed by `external({ key, content })` (the turn at work, an import's author and time), else to `externalAuthor`. It is asked when the store finds the change, so a host lists the store before a turn is over. The lines the change put there get that attribution as well, and lines that were there keep theirs, so what a person writes in a file by hand is kept from agents like the rest. Which also means: a host whose agent edits these files with its own file tools has to say so in `external`, and one that opens a directory of notes nobody has said anything about yet makes them all the `externalAuthor`'s (`owner` by default). A throw costs the attribution, not the revision.

`openMemory({ store })` returns a `MemorySpace`: `apply` (guard → lineage → commit), `blame`, `catalog`, `findings`, and upkeep (`plan`, `stage` → `finish`, `fail`, `recover`, checkpoint kept in `state`). `memoryTools(space)` / `stageTools(stage)` are the tool view; `createFileView(space, dir)` (`/fs`) is the file view, where the store wins a conflict and the discarded local text is returned to the host (`conflicts`; `refused` for a note that may not be written).

**Writers at once.** A write is based on the versions its caller read (`bases`; default: those there are when `apply` is called, also if others are then still being written). A note that has moved on since is a `conflict`, checked before the guard, and nothing of the write lands; different notes do not conflict. Line metadata is one set for the whole space, so no two writes may work it out from the same start:

- In one process, writes to one store object take turns, in the order of the calls, through any number of `MemorySpace`s, tools, file views and jobs.
- Across processes, a store with `revision()` refuses a commit worked out from what another has since changed (`stale`), and `apply` works it out again from what is there now, guard included: the caller sees only success, a conflict, or, after `memoryDefaults.apply.attempts` times, `rejected`. A store of a host's own with `commit` should have `revision` too (the testkit checks it); without it only the first point holds.
- `createFsStore` has both, for edits made to its files by hand while a write is under way. It has no lock between processes: one process, and one store object, per directory.
- An upkeep job adds what it found of lines (`confirmedAt`, `verdict`) to the metadata of the moment it lands, so what others wrote in other notes while it ran keeps its own.

**Clearing a space.** `space.clear(attribution)` erases it: every document, soft-deleted ones too, their revisions, who wrote each line, and the upkeep's state. It is for the host: no tool calls it, the guard is not asked, and there is no way back. All stores here have it (`MemoryStore.clear`); a space whose store has none has no `clear`.

- **Nothing from before fits what is written after.** Keys are created anew with base 0, but versions go on above the highest there was, which is all that is kept. So a write based on an old version, and a job that was under way, are conflicts, and an index reads a note of the same name again.
- **Not in the space, so not erased**: an index has the old text until it is next synced (`memory_search` does so before it searches); sessions keep what they read, and hear with their next message that the notes are gone; backups are the host's.
- SQLite and Postgres do it in one transaction. SQLite leaves deleted text in the file until the page is used again, unless `sqlSecureDelete(db)` was called before the notes were written over or deleted, and in the WAL until `sqlTruncateWal(db)`; Postgres until it vacuums.
- `createFsStore` deletes its documents (what `include` takes), `history/`, `state/`, `line-meta.json`, and what a crash left half written; other files stay. These are many deletions: interrupted, call it again. What the disk or its snapshots keep is out of reach.

## More spaces

An agent has one space of its own. It may be given others beside it (`memorySpaces({ spaces })`, a function read at every call and turn): notes it shares with other agents, or that matter only at times.

- **The tools take a space by name** (`memoryTools(space, { spaces })`): every tool has an optional `space`; without it, the agent's own. It is a plain string checked at the call, so a session's tools stay as they are while spaces come and go.
- **Their notes are not in the opening**, only a line for each space (`list: false`: not even that). A host that wants one's entry note there too adds `memorySource(space, { id, kind })` and `memoryResolver(space, { id, kind })` with an id and kind of its own.
- **What others change reaches a running session** with its next message, as stable context the opening did not have, so the engine's delta tells it, tells it again after a compaction, and takes it back.
  - Only of notes the session has read or written whole, line by line (`was`, `now`), and of notes that are gone or new in a space it has touched. Its own writes are not news.
  - It has touched a space once a call names it, whatever comes of the call: a list, a search, a read of a note that is not there. The notes there were before that call are the ones it knows of. A new one is told by its title and first sentence (`notes/x.md is new: Title — First sentence.`), not its text, until the session lists the space or reads it.
  - A tool of the host's own that gives a note says so by reading it through `MemorySpaces.read(space, key)`; one that finds no note there has touched the space all the same.
  - At most `changesTokens` for all spaces together: a note whose lines do not fit is only named. That is under the drift that recycles a session, so other people's writing does not cost a session its context.
  - What the session was given is kept (`store`) with the session it is about (`ContextScope.session`): it holds after a restart, and a new session has been given nothing.
- **The agent's own space needs none of this**: its entry note and catalog are stable context, so another session's change to them is in the delta. Another of its notes, read and then changed elsewhere, is not told.
- `MemorySpace.watch` (and `watch` of both sources) says when a change landed through that object, for a host that acts between turns. The engine does not need it: it asks the sources at each message. Nothing is steered into a turn that is running.

## A part of a space

```ts
narrowSpace(space, { read: (key) => boolean, write: (key) => boolean, entry?: string }): MemorySpace
```

One space can be given to several conversations, with another part of it for each. What `narrowSpace` returns is a `MemorySpace`, so the tools, sources, the file view and `memorySpaces` take it as any other.

- **What cannot be read is not there.** Not in the list, the entry note and catalog, a search, a finding, a changed note told to a session, or what a watcher hears. A refused write has the same words whether there is such a note or not. A search still finds as many as were asked for.
- **`write` is within `read`.** A note that cannot be read cannot be written, or a conflict would tell of it. Both are asked at every call.
- **`entry`** is the note that takes the entry note's place in the opening. The space's own is not there then.
- **A write is the space's own**, with its versions, metadata and watchers. Another part that has the note is told of it as of anybody's change.
- **The guard is asked about the part.** A part with one note could otherwise empty it, as that is little of the whole. `maxFiles` is for the whole space, and says only that there is no room.
- **Who wrote a line** is, for the part, who put it in one of the part's notes. Metadata is kept once per line for the whole space, so it also has which write put a line in which note (`LineMeta.put`), and the part is told of its own notes alone. It is not told what a line was made from, nor when upkeep confirmed it: both can come from notes outside. A line taken out of a note and put back is by who put it back. A line stored before `put` was kept is `unattributed` in a part.
- **A person's lines** are kept from an agent's changes where the person wrote them in the part. That the same line is a person's in a note outside does not refuse a write here, since the refusal would tell of it.
  - A person's line stored before it was kept where they wrote it (no `notes`) is theirs in each of the part's notes that nobody is known to have put it in since. The notes outside are not looked at, so nothing there can be told from it.
- **Not for a part:** `clear`, upkeep (`plan`, `stage`, the checkpoint), metadata given with a write, writing through `store`, and `store.changes`, whose cursor moves with every write, also with those outside. A part has `part: true`. The kit's `memory({ space })` does no upkeep on one, and throws when `upkeep` is asked for: run it on the whole space.
- **As files**, a note that may not be written (`space.writable(key)`) is read-only. A tool can replace such a file all the same: `capture` then puts it back, says so in `refused` with the text that was lost, and sends the other changes.
- **With an index, each part needs a `source` of its own** (`memoryTools(view, { index, source })`), since a sync removes what its space does not have.
- It keeps notes from what goes through it. A runtime's own file tools do not, where the notes are files.

## Search index

Retrieval indexes are derived: nothing lives only in an index, and dropping one and syncing again gives the same answers. `@rien7/agent/index` defines `SearchIndex` (upsert / remove documents of chunks, `search`, per-source `versions` and `state`) with one matching rule on every backend — every whitespace-separated query term occurs in the chunk, ignoring case — so CJK text needs no tokenizer. Ranking may differ (BM25 on SQLite, density in memory). Queries filter by source, document key, chunk attributes and an `at` time range, and sort by relevance or time.

| Backend | Matching | Ranking |
| --- | --- | --- |
| `createMemoryIndex` | linear scan | term count / √length |
| `createSqliteIndex` (injected bun:sqlite or node:sqlite) | FTS5 trigram for terms ≥ 3 characters, `instr` for shorter ones | BM25 |
| `createPgIndex` (`/pg`; same clients as the PG store) | `LIKE '%term%'`; `trigram: true` adds `pg_trgm` and a GIN index | same as in memory, in SQL |

One SQLite connection may serve several stores (the inbox, the kit's kv, an index, memory). Each connection has one queue (`sqlQueue`, `sqlTransaction` in `@rien7/agent/index`): every statement of every SQLite store goes through it, so nothing lands in another store's open transaction, where a rollback would take it, and no `BEGIN` meets one already open. Code that runs inside a queued call or transaction (an inbox `deliver` hook, `unattached`'s `use`) may not use any store on that connection, to read or to write: the call would wait for itself, so it rejects at once with `SqlError` `nested`. Stores in another database are fine. Callers are told apart by async context (`AsyncLocalStorage`), so everyone else waits their turn (what may be used inside: "Inside a transaction" in `inbox.md`). A store's setup at creation runs at once and throws `SqlError` `transaction_open` while a queued transaction is open (`sqlSetup`): create the stores at start, before using them, or later with `await sqlQueue(db, () => create…({ db }))`. On Postgres there is nothing to queue: node-postgres and Bun.sql give a transaction a connection of its own, and PGlite holds other queries until its transaction ends.

PG clients are one small interface (`query` plus `transaction`, in `@rien7/agent/index/pg`): PGlite fits it as is, `fromNodePg(pool)` and `fromBunSql(sql)` adapt the others. Both PG backends take a table `prefix`, send only text parameters (JSON as `$n::text::jsonb`) and read JSON back as text, so driver type parsing never matters; opaque JSON (state, line metadata, attributions) is stored as text so it round-trips byte for byte. Tests run the contracts on PGlite, and on node-postgres and Bun.sql over the wire through pglite-socket.

A `Corpus` lists its documents with versions and loads chunks on demand; `syncIndex(index, corpus)` re-reads only documents whose version changed and removes the gone ones, so it can run before every search. `memoryCorpus(space)` makes one document per live note and one chunk per distinct line (id = line id; attrs `line`, `author`, `origin`; `at` = when the line was written). `memoryTools(space, { index })` searches through it and returns lines with author and time; without an index it falls back to the store's own `search`. A conversation corpus (messages after compaction, searchable by text and resolvable by ref) belongs with the context package and uses the same index.

## Upkeep and schedule

- **Budget**: one root (tokens at session start, default 4000) splits into entry note 60%, catalog 30%, findings 10%; health thresholds use the same numbers.
- **Catalog** replaces hand-kept index links: every `notes/*.md` with title, the first sentence under it (`excerpt`) and last change; other files in the space are strays. In the context, excerpts take what the titles leave of the catalog's share, by key, so an edit does not change which notes have theirs.
- **Health** findings are recomputed, never stored, each with a stable `key` (hint cooldown) and `weight` (order under a short budget): entry over budget, note too large, stray file, unsourced lines, stale notes (neither changed nor confirmed for 90 days, or for the days the note has of its own: `HealthPolicy.staleDaysOf`, by path).
- **Job**: `plan` takes evidence after the checkpoint cursors (system-written text excluded; stops at the first item over budget so each conversation's prefix is contiguous; one item always taken) and the oldest unchecked agent lines with job-local handles. `verify` runs the guard in job mode, carries lineage with the job's evidence as provenance, applies the report, computes stats from the diff, and warns (not fails) when the entry note is still over budget. `advance` merges cursors monotonically on `applied` / `nothing`; `failed` keeps them and counts toward the local day. `begin` / `recover` record a job interrupted by a restart as failed.
- **Schedule** (`decide`, pure): `idle` → hint when findings exist, suppressed for 24 h unless findings are new or the entry note grew 25%; `recycle` → job before a session recycle when work is pending (job level); `manual` → always (unless busy or running). Clock-driven runs (a nightly job, catch-up, retries) are host glue: a timer starts the job as idle work (`run.background` in `@rien7/agent/run`, which yields to turns) and reads `runs.daily` / `failures` from the checkpoint.

## Open

- Upkeep levels: `hint` (idle-edge nudge with findings) by default, `job` optional. A hint tells the agent only of what it can act on (the kit's `upkeep.hintKinds`: not stale notes, which are for a person to confirm); the rest stays in `findings()` for the host.
- Rebuild line metadata from `history` when a store has documents but no metadata (today such lines start as `system/unattributed`).
- Runtime binding for context goes through a capability surface filled from oar's `Session`; no per-runtime packages.
