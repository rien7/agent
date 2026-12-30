# Context

What the model sees each turn, and how it gets into any runtime. Same rules as the memory package: pure core, capabilities by presence, no product copy, constraints in code.

## Terms

"Conversation" means three things across the packages; they are kept apart:

- **context conversation** (`engine.send(conversation, …)`, `ContextScope.conversation`): one agent's continuous context, the ledger and records of the sessions that carried it. A run has exactly one.
- **stream** (`@rien7/agent/inbox`): a record of entries people and agents share (a chat, a job, a group). One context conversation reads many streams.
- **archived conversation** (`ConversationArchive`, `conversationCorpus`): what recall searches and resolves, by id. Over the inbox (`inboxArchive`), one archived conversation is one stream.

## Pieces

Discussed and built in this order; each depends only on the ones above it.

| # | Piece | Question it answers | Status |
| --- | --- | --- | --- |
| 1 | blocks + delivery | The unit of context and how each unit is delivered | done (`core/blocks`) |
| 2 | budget + pack | Budgets from the window; which blocks go out at which level | done (`core/budget`, `core/pack`, `core/render`) |
| 3 | surface | What a runtime can do, by presence, filled from oar declarations | done (`core/surface`; oar in `@rien7/agent/oar`) |
| 4 | ledger + lifecycle | What the session's context still holds; when to refresh or recycle | done (`core/ledger`, `core/lifecycle`) |
| 5 | sources + engine | Where context comes from; the pieces run together, a recycled session opening from the same sources | done (`core/source`, `core/plan`, `core/trace`, engine, `/sources`, `/testkit`, `/testing`) |
| 6 | references + recall | Resolve refs to cards; search old conversation after compaction (over `@rien7/agent/index`) | done (`core/card`, `recall`, conversation resolver + corpus, `memoryResolver`) |

## Decisions

1. **Turn context is part of the record.** What goes with a user message is stored with it (`TurnRecord`: message id, the exact text, the ledger entries) and replayed verbatim, never recomputed; on retry the first record wins. Another session than the one it went to also gets what that session lacks, in front of it ("A message sent again in another session"). Nothing is attached without being stored: context that disappears from earlier messages changes the cached prefix and hides what the model's earlier answers relied on.
2. **Stable context is not rewritten mid-session.** A session keeps the stable context it opened with (`StableSnapshot`). `stableDelta` gives the cumulative change since then, line by line and order-insensitive; it is delivered as a once block. Drift beyond `budget.drift` recycles the session at the next idle point.
3. **Blocks carry content and delivery, not wording.** Framing is the host's renderer; the default renderer is a neutral tag format. A renderer keeps each block's text inside its frame: the default escapes the `<` of `<context` and `</context` in text and summaries (`framedText`), so content quoting the format cannot close its block or open another.
4. **Lower levels, never cut text.** A block has up to three levels: full text, a one-line `summary` (≤ 80 tokens), or a count shared with the other blocks of its source. With a `ref` the full text is one tool call away, so lowering loses nothing; the model never sees half a list it could take for the whole. Without a resolve tool, lowered blocks are reported as not retrievable. A `whole` block is the exception: part of what was asked (something a person attached to the message), it always goes out in full.
5. **Budgets are shares of the context window** (`deriveContextBudget`), calibrated later from measured `TurnRecord` sizes.
6. **What the context still holds is not re-sent.** A once key already delivered, or a turn block whose content is unchanged since its last delivery, is skipped, as long as the message carrying it is still in context (piece 4 voids entries whose carrier was compacted away, so they go out again). A message is in context once its turn starts, not when it is sent (decision 14).
7. **Tools are never text.** Tool definitions go through the runtime's tool registration (piece 3), not into context blocks. The tool set is fixed when a session opens; changes the runtime cannot take wait for the next open.
8. **Refresh before recycle.** Resuming with the current opening clears stable drift without losing the conversation, where the runtime applies it (at once, or at the next compaction). A new session is only for what refresh cannot fix: no refresh, `turnTotal` spent, too many compactions, cold idle, a context near the window that the runtime cannot compact.
9. **The surface declares, the host acts.** Surface functions say what to do (open with this option, refresh, recycle, defer a tool change); the host does it. Per-turn context needs no capability: it is joined to the user's text, so the runtime's own transcript holds it verbatim. The engine (piece 5) is the host's side done once: it acts through a `ContextHost` port.
10. **No handoff step.** Nobody writes a brief when a session is retired: a recycled session opens from the same sources as any other, told that it replaces one (`scope.opening`). Where the work was is read from what was written while working: the host's own objects, the conversation, and the runtime's trace (todo list, actions, last words). Nothing depends on a hidden turn, so a crash loses nothing, and the opening carries no announcement (a "you were recycled" header made fresh sessions run recovery rituals instead of answering).
11. **Sources read, owners write.** A source never writes. Memory is written by the agent's memory tools; the todo list by the runtime's own todo tool, read back as it is written; the host's objects by the host's tools.
12. **The host owns what is shared; the runtime keeps the scratch.** A host declares what it owns (`owns: { memory, schedule }`) and the runtime's own version is turned off (oar's `nativeMemoryDefault`, else the runtime's known switch; native scheduling tools disallowed). Scratch stays with the runtime (todo lists, sub-agents, in-turn shells) and is only read back.
13. **Unknown is not empty.** A source that fails is reported, never taken as having nothing. A recycle whose opening cannot be built (or whose open fails) keeps the old session and holds recycles back for `retryMs` (6 h); at a turn, a failed source's stable content is kept out of the delta, and once the model was told of a change, nothing about the stable context goes out until every source of it can be read again. A resume that fails for a reason that is not the session's (`ContextHost.gone`, or a source) fails the call and keeps the session. A first session opens without a failed source unless it is `required`.
14. **Sent is not held.** What a message carries is pending until its turn starts, and pending counts as not held, so a message packed behind it carries the same again. The pending list is stored before the host gets the message, and one an earlier process left counts as withdrawn. Of the two ways to be wrong, sending twice costs tokens; believing that the model has what it never got leaves it without.
15. **One writer.** Only the engine writes its state, one operation on a conversation at a time. What a host learns about a session (a turn started, a message was dropped, the session has another id) it tells through a call or the session's sink; there is no way to edit the ledger from outside, because an edit during a resume or a send would be lost.

## Budgets

| Budget | Share | At 128k | Caps |
| --- | --- | --- | --- |
| `stable` | 10% of window | 12.8k | The opening context |
| `turnCap` | 1.2% of window | 1.5k | One turn's turn + once blocks |
| `turnTotal` | 12% of window | 15k | Turn + once tokens of one epoch (reset by compaction); when spent, recycle at the next idle point. A trigger, not a budget |
| `drift` | 50% of `turnCap` | 0.77k | Stable drift that calls for a recycle; the delta still fits one turn |

A turn always packs within `turnCap`; `turnTotal` never starves a turn. `whole` blocks are outside both, as the message is: they take nothing from the others, and do not bring a recycle closer (`Packed.outside`).

A source with a limit of its own can make it relative too: `ContextScope.window` is the window as far as it is known at that moment.

A host with limits of its own gives them in tokens (`limits: { stable, turnCap, turnTotal, drift }`, each in place of its share; `policy.coldTokens` and `compactTokens` likewise). `Infinity` is no limit: with it on `stable` and `turnCap` nothing is ever lowered or left out. `drift` is a share of `turnCap`, so without a cap it needs a limit of its own for drift to recycle.

## What goes where

| Delivery | Content (high priority first) |
| --- | --- |
| stable | identity and role → owner's instructions → mechanism → environment (time zone) → memory entry note (≤ 2.4k) → notes catalog (≤ 1.2k) → domain, skill and role catalogs |
| turn | time, the turn's source ids, current page, referenced records and attachments, trigger and follow-up events (lowest; summarised first) |
| once | the stable delta, owner edits to memory, changes since the last turn, attention changes, the day's idea, memory health findings |
| not context | tool definitions (surface tool registration) |

## Pack

`packStable(blocks, options)` builds the opening context; `packTurn(blocks, { …options, held })` the context of one message. The pools never lend to each other. Over budget, lowest priority first: blocks become their summary, then counts grouped by source, then leave (a once block is deferred to the next turn, anything else dropped); then blocks are raised back, highest priority first, while they fit. Sizes are measured on the rendered text. The result reports `placed` (with levels), `omitted` (level, ref, retrievable), `unchanged`, `already`, `problems` (malformed blocks are left out), and `delivered`, the ledger entries for the `TurnRecord`. Count-level and summary-level blocks count as delivered: their text is a ref away. When the runtime cannot resolve refs, the ledger treats them as not held.

The stable delta is told again when the content changes back to an earlier state, and when nothing differs from the opening any more a block with the same id says so (`= opening`, key `stable-delta@none`).

The stable delta keeps full priority; if it ever does not fit, removed and changed lines go first and the session recycles after the turn.

## Surface

`Surface { opening?: { mode: replace | append, refresh?: immediate | next_compaction }, toolChanges?: full | additions | none, manualCompaction?, compactionEvents?, window? }`. Unknown is treated conservatively: no refresh, tools fixed.

- `planOpening`: the stable text as a session option, or, without one, a once block (`opening@hash`) for the first message, re-sent after compaction like any once block.
- `driftRemedy`: `refresh` (immediate), `refresh_at_compaction` (supply the current opening on every resume; it takes effect at the next compaction), or `recycle`.
- `OpeningState` (`opened`, `resumed`, `compacted`): which opening the model holds; stable deltas are measured against `active`, and a `pending` opening becomes active when a compaction completes.
- `planTools`: tool changes that apply now and those that wait.
- `windowOf` / `budgetFor`: the reported window, else the declared one, else 128k.

`@rien7/agent/oar` (the oar adapter, its own package; agent-context does not depend on oar): `surfaceFromOar({ runtime, declaration, prefer })` reads `refusedSessionOptions`, `resumedSessionOptions`, `mcpToolsListChanged` and `manualCompaction`, never runtime names; `openingOptions(plan)`, `composeInput(context, text)`, `onCompaction(session, listener)` (completed only, of the root session: a child session's compaction is its own), `observe(session)` (context usage). Tools bind through the same package (`toHostTools`).

Measured in oar 0.159.1 (pinned by `test/oar.test.ts`):

| Runtime | append on resume | replace on resume | tool list changes | manual compaction |
| --- | --- | --- | --- | --- |
| claude | next compaction | next compaction | additions | supported |
| codex | next compaction | immediate | none | supported |
| pi | immediate | immediate | full | supported |

No runtime declares `compactionEvents` yet (unmeasured); refresh at compaction is still safe without it, since until a compaction is seen deltas keep going out and drift past the threshold recycles.

## Sources

`ContextSource { id, blocks(scope), resolve?, watch? }`: capabilities by presence. `scope.opening` is present only while a new session's opening is built (`reason: new | recycle`, `warm`, the `previous` session, the `trigger` message, the message to `resend`); sources return `opening` blocks only then. `scope.session` is the session the blocks go to, by the id it was opened with, absent in an opening: what a source remembers of a session holds while it is the same. An opening alone does not say that the context is a new one: it may not come about (a recycle that fails keeps the old session). A compaction gives no opening and leaves the session's id. Every source passes `sourceContract` (`/testkit`): well-formed blocks naming the source, opening blocks only in an opening, the same scope gives the same blocks, every ref it gives resolves.

A block may carry `standing` (`live` state read now, the agent's `own` earlier notes, a `record` of what happened) and neutral `attrs`; the default renderer writes both as attributes, so the model weighs an old note against live state without being told how.

| Source | Package | Gives |
| --- | --- | --- |
| `memorySource(space)` | `@rien7/agent/memory` | stable: the entry note (ref `memory:note/<key>`), the notes catalog (`- key: title — excerpt`, no times so edits elsewhere are not drift); every note resolves |
| `memorySpaces({ spaces }).source` | `@rien7/agent/memory` | stable: a line per further space of notes; what others changed in notes the session read there (`memory.md`, "More spaces") |
| `inboxSource({ inbox, reader, focus })` | `@rien7/agent/inbox` | turn: each focused stream's unread entries (`record`), one line per other inbox item; once per session (so again after a compaction): the focused stream's last read entries |
| `traceSource({ read })` | `/sources` | opening, on a recycle: the replaced session's last actions (`record`, failed ones `!`); when warm, the open steps of its todo list if written within 2 h (`own`) and its last words of its last turns (`own`). For a turn that goes on in the new session: all its calls (`trace.turn`), and the actions are then those before it |
| the host's own | the host | e.g. its work items, open questions, running workers, as `live` blocks |

The trace (`core/trace`) is recorded from the runtime's events as they happen: tool calls with a one-line detail and failure, the text after a turn's last tool call, and the todo list (`core/plan`: `TodoWrite`, `update_plan`, codex `turn/plan/updated`, ACP `plan`; each call replaces the list). It also keeps which files the calls were about (`paths`: what those that did not fail named as `path` or `file_path`, the last 200).

It also keeps the turn being worked on (`turn`: the message's id and every call since it was first sent, in whichever sessions, up to 500), each `started`, `done` or `failed`. A call whose input has none of the fields the detail comes from shows the start of its input. A turn that may miss calls says so: `partial` when a process died within it or calls came after its end, `more` for those past the limit.

**When it is stored.** The engine has the trace in memory, and what reads it through the engine (`engine.trace`, the opening of a recycled session) sees it as it is; `engine.trace` first waits for the events told before it to be recorded. In the store it is written at once when a turn ends (`turn_ended`), and otherwise at most `traceMs` (default 1 s) after its first change since the last write, with all the changes in between: a tool call is three events, and each used to write the whole trace. So of a process that dies within a turn, the trace loses at most the last `traceMs` of tool calls and todo list changes. The text of the turn that was running is stored only with a later event, so its last words may be missing, as before. Nothing else waits: the ledger, what a message carried and the turn records are stored before the host gets the message. `engine.flush()` stores what is due (the kit calls it as an agent closes). A write that fails is made with the next change. `traceMs: 0` stores every change as it comes.

## Engine

`createContext({ host, sources, store, owns?, required?, openingBlocks?, policy?, shares?, limits?, renderer?, resolvable?, keepTurns?, traceMs?, after?, observe?, onRecord? })`:

| Call | Does |
| --- | --- |
| `open(conversation)` / the first `send` | asks every source for an opening; packs stable + opening blocks; opens through the host with the owned capabilities and a sink for the session's events |
| `send(conversation, { id, text, images? })` | asks the sources; packs turn and once blocks the context does not hold, plus the stable delta; prepends them; records the exact text (and image paths) with the message (a retry sends both again verbatim); sends, images as the runtime's image input. `pending` in the result: its turn has not started |
| `commit(conversation, messageId)` | the turn of a pending message started: the context holds what it carried |
| `withdraw(conversation, messageId)` | the model never got the message, or the runtime took it back out: what it carried goes again. Under the same id it is packed anew |
| `adopt(conversation, session, { lastTurnAt? })` | takes over a session from before the engine, as opened with the stable context as it stands |
| `idle(conversation, turn_end \| tick)` | `decide`; compacts, refreshes (resume with the current opening) or recycles. A recycle builds the new opening first and keeps the old session when any source fails or the open fails |
| `recycle(conversation, switch \| restart)` | the host needs a new session now (model or runtime changed, cannot resume) |
| `renew(conversation, messageId)` | this message's turn outgrew the session: a new one for it to go on in, or why not ("A turn that goes on in a new session") |
| `record` / `compacted` | the runtime's events; the oar host feeds them through the sink, and late events of a replaced session are ignored |
| `flush()` | stores what was put off (the trace, "When it is stored"); before the store is closed |
| `resolve(ref)` | the first source that has it, for the host's resolve tool |

**A turn that goes on in a new session.** After a turn failed because the context was too large, `renew` recycles warm (reason `overflow`), and the next `send` of the same message goes to the new session. That is safe only if the model can see what the turn already did, so:

- The opening carries every call of the turn, in full and beside the budget: a block that names the message (`Block.turn`), which `traceSource` gives as `trace.turn`. `✓` is a call that ended, `!` one that failed (perhaps after part of its effect), `?` one not seen to end, which may have taken effect. The words around it are `turnText`.
- It is refused, and the session stays, with `why`:

| `why` | When |
| --- | --- |
| `fresh` | the session had this message alone and the turn made no call in it: the input itself is too large |
| `unrecorded` | the calls may not all be known: the host reports no turn ends, a process died within the turn, calls came after its end, or the message was sent `pending` (the calls until its turn started are not told apart) |
| `unlisted` | more calls than are kept, a list larger than the stable budget, or no source that gives it |
| `failed` | a source failed, or the host could not open the session |

- A session opened for this and lost before the message went (a restart) is replaced once more, with the list, and not resumed without it.

**A message sent again in another session** than it was recorded for keeps its text, and gets in front what that session lacks: its own opening where that goes with the first message (the old session's is taken off), and the turn and once blocks that are neither held there nor in the message. The record is then this one. In its own session it goes verbatim.

`observe(event)` sees what the engine did, as `ContextEvent`s: `opened` and `resumed` (with what the opening packed), `open_failed`, `committed` and `withdrawn`, `sent` (which blocks went out at which level, which were lowered or skipped, the drift, the budget, failed sources, the exact text), `decided` (an idle point's decision and outcome), `compacted`, `synced`, `sync_failed`, and `recorded` (each runtime event as the trace records it). It sees and does not steer; a throwing observer is ignored. Without one the engine builds no events (the packing facts hash every block). The kit turns these into telemetry (`telemetry.md`). `onRecord(event, { session })` hears only the runtime's events, as `recorded` has them, and costs nothing else: the kit always listens, to know the tool calls in flight.

Ports: `ContextHost { surface, open, resume?, gone?, holds?, send, compact?, close, observed }` (`oarHost` in `/oar`), `ContextStore { get, put }` (JSON; `put(key, undefined)` removes; `memoryContextStore`). Turn records exist to replay a resend, so only the newest `keepTurns` (default 20) per conversation are kept, and older ones are removed. Operations on one conversation run one at a time. A host whose sessions live in its process says which it `holds` (`oarHost` does): a recorded session it does not hold, after a restart, is resumed with the current opening before it is used, and when that fails (or the host cannot resume) it is replaced by a new one, warm (a `restart` recycle), unless `gone(session, error)` says that the error is not about the session (`oarHost`: `resumeGone`, a session oar says is archived or in use). After a restart nothing delivered earlier counts as held: a compaction may have gone unseen. A resume may return another id for the session. Without an opening option the opening goes with the first message and again after each compaction.

`send` of the host returns when the turn has started, or `{ pending: true }` when the message waits behind a running turn. The host then reports `started` or `withdrawn` through the session's sink, or calls `commit` / `withdraw`; it does not await them inside `send`, which they wait for. A `send` that throws leaves nothing held. `oarHost` prompts, which starts the turn, and withdraws a message whose input the runtime reports dropped (`input_dropped`).

With `openingBlocks: "first_message"`, `opening` blocks do not go into the runtime's opening but once in front of the first message that starts a turn, within what the stable blocks left of the `stable` budget: a resume with a new opening does not lose them, and other people's words are not read as instructions.

## References and recall

A reference is `domain:noun/id`. An id has letters, digits, `_`, `-` and any character outside ASCII but spaces and controls (`domain:noun/été`). In a link target the id may be a path (`[旅行](memory:note/notes/trips.md)`: segments joined by `/`, `.` inside a segment, no `.`/`..` segments, no trailing dot); bare references in text are ASCII and never paths, so a sentence's full stop is not taken in. A bare one that goes on in letters like `é` or `я` is not read as a shorter one: it is none, and needs a link.

`Resolver { id, kinds, resolve(ref, { scope, budget, cursor }), find? }` owns ref kinds and turns a full reference into a `Card` (text paged within a budget with `pageText`, `more` cursor, `title`, `at`, `attrs`, the `refs` it mentions). With `find` it resolves short references (`alias:` + the id's last 10 hex digits) within a scope; several matches are reported as `ambiguous` with the candidates, never guessed. Unknown records are `null`. Every resolver passes `resolverContract`.

| Resolver | Package | Kinds |
| --- | --- | --- |
| `conversationResolver({ archive, kinds })` | `/sources` | the host's message kind: text, `from`, `at`, conversation |
| `memoryResolver(space)` | `@rien7/agent/memory` | `memory:note`: title, last change, text, links |
| a plugin's MCP servers | `@rien7/agent/kit/external` | `mcp:<plugin>`: a resource's text, or the list of a server's (`plugins.md`, decision 15) |
| `scriptedResolver` | `/testing` | fixed records |

The host's `ConversationArchive { versions, messages, get, around?, find? }` (read-only, one agent's conversations) also feeds `conversationCorpus`: one search document per conversation, one chunk per message (`from`, `ref`), synced into a `SearchIndex` at every idle point.

With `resolvers` or `recall`, the engine has `tools` (absent otherwise); the host registers them with every session (`toHostTools` from `@rien7/agent/oar` on oar, scope `{ conversation }`). Their presence makes lowered blocks whose ref has a resolver retrievable, so the ledger holds them; with `aliases`, such refs are shown short.

| Tool | Does |
| --- | --- |
| `context_resolve(ref, cursor?)` | a full or short reference to its card, page by page |
| `context_search(query, scope?, since?, until?, sort?, limit?)` | earlier messages by words (all must occur), in this conversation (default) or all; a ref and the matching part per hit |
| `context_read(ref, before?, after?)` | the messages around one (default 3 each side); given a reference to another record, it says that `context_resolve` reads it |

Nothing announces them after a compaction or a recycle; their descriptions say what they reach.

## Ledger

One per session, persisted as JSON (`ledgerToJson` / `ledgerFromJson`) in the host's state store.

- `held(ledger)` for packing: this epoch's once keys and latest turn deliveries the model has in full or can fetch. Lowered blocks the model cannot fetch are not held, so their full text goes out when it fits.
- `stageTurn` / `commitTurn` / `withdrawTurn`: a message on its way, its turn's start (in the epoch it starts in), and a message the model does not have. Of a turn block and the stable delta only the latest delivery counts, and not while a pending message carries another one.
- `recordTurnEnd`: idle time counts from the end of a turn (`turn_ended`, or `idle(turn_end)`). `recordRestart`: nothing delivered counts as held.
- `recordTurn`: `stageTurn` and `commitTurn` in one: the turn's `Packed.delivered` and tokens; a message already recorded (a retry) changes nothing. `deltaComplete: false` makes a recycle due.
- `recordCompaction`: a completed compaction starts a new epoch and voids every delivery, since the runtime does not say which messages survive; a pending opening becomes active; turn tokens reset; compactions count up.
- `recordResume`: the opening supplied on a resume or refresh (`OpeningState`).
- `deltaBlock(stableDelta(ledger.opening.active, current), { budget })`: the cumulative stable change as a once block in a neutral diff (`@ id`, `- line`, `+ line`), removed lines first; keyed by the whole delta, so a further change sends a new cumulative block.

## Lifecycle

`decide({ event, ledger, surface, budget, drift, observed })` → `none`, `compact`, `refresh`, `recycle(reason, warm)`, or `wait(due)` when input is queued. Decisions are acted on only at an idle point (a turn ended with nothing queued, or a tick while nothing runs). Nothing is decided on unknown usage. A recycle is `warm` unless the session went cold. After a failed recycle, recycles are held back for `retryMs` (6 h), except the host's own (`switch`, `restart`), which stay due until one is done or, for `restart`, the session is resumed after all; the others are decided again from the facts. A refresh still happens.

| Due | When |
| --- | --- |
| a marked recycle | e.g. `drift_overflow`: a delta did not fit a turn |
| `compactions` | completed compactions ≥ 3 |
| `turn_total` | this epoch's turn tokens ≥ `turnTotal` |
| `refresh` | drift ≥ `budget.drift` and the opening applies at once on resume |
| `drift` | drift ≥ `budget.drift` otherwise (refresh only at compaction, or not at all) |
| `cold` | on a tick: idle ≥ 60 min (12 min when the runtime reports a five-minute cache) and context ≥ 50% of the window (the cache is gone; recycle instead of recomputing) |
| `window` | the runtime cannot compact, and the context is ≥ 60% of the window. A runtime can when the host can ask it to (`manualCompaction`), or when it compacts by itself: it declares `compactionEvents`, or one was seen in this session |
| `compact` | the host can ask for one, the context is ≥ 60% of the window, and none was asked for in this epoch |
| `switch`, `restart` | marked by the host (`engine.recycle`) |

## Design choices

Chosen: per-turn context stored and replayed verbatim, first record wins; once state that survives compaction; volatile facts kept out of the opening context, time per turn; tools only through the API, loaded on demand; window-relative budgets. Avoided: memory re-sent whole on every edit; uncapped persona and memory files; ephemeral, unstored context; recall results injected every turn.

## Open

- Recall over the trace (past tool calls) and backlinks on cards (who mentions this record) are not built.
- Memory lines the agent wrote in this session (and epoch) need not come back in the delta: lineage knows the writer, the memory source does not use it yet.
- Opening priorities across sources (memory vs. conversation vs. trace vs. the host's) are set per source; calibrate on real openings.
- `refresh_at_compaction` runtimes: the engine does not yet resume with the current opening ahead of a compaction, so their drift recycles.
- What is in the files the agent touched needs a filesystem source; not built. Which they were is in the trace (`paths`).
- Calibrating token rates from measured usage (`observe`): record first, adjust later.
