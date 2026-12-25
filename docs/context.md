# Context

What the model sees each turn, and how it gets into any runtime. Same rules as the memory package: pure core, capabilities by presence, no product copy, constraints in code.

## Pieces

Discussed and built in this order; each depends only on the ones above it.

| # | Piece | Question it answers | Status |
| --- | --- | --- | --- |
| 1 | blocks + delivery | The unit of context and how each unit is delivered | done (`core/blocks`) |
| 2 | pack | Given blocks and a budget: what goes where, what is cut | next |
| 3 | surface | What a runtime can do (set the opening context, attach per-turn context, report compaction, start a session, take tools), by presence, filled from an oar session | |
| 4 | ledger + lifecycle | What a session has been given; when stable drift or compactions call for a new session | |
| 5 | brief | The handoff written before a session is retired, so the next one continues | |
| 6 | references + recall | Resolve `domain:noun/id` refs to short cards; search old conversation after compaction (over `@rien7/agent-index`) | |

## Decisions

1. **Turn context is part of the record.** Blocks delivered with a user message are stored with it (`TurnRecord`: id, source, text, hash, once key) and replayed verbatim; nothing is recomputed on replay, so replays and forks see exactly what the model saw. Transcripts grow by that much; the turn budget bounds it.
2. **Stable context is not rewritten mid-session.** A session keeps the stable context it opened with (`StableSnapshot`). When the sources' stable blocks change, `stableDelta` gives the change line by line (order-insensitive; moves, blank lines and trailing spaces are not changes) with its size in tokens; the host delivers it as a `once` block. When accumulated drift passes a threshold the lifecycle (piece 4) recycles the session at the next idle point, and the new session opens with fresh stable context. This keeps prompt caches valid and the model never holds stale facts without being told.
3. **Blocks carry content and delivery, not wording.** Headings and framing ("this is your memory") are the host's. Packages ship no product copy, as in the memory package.

## Blocks

`Block { id, source, delivery: stable | turn | once, text, priority?, shrink?: lines | whole, refs?, key? }`. Ids are dotted lowercase (`memory.entry`), unique within a collection and stable across turns; `checkBlocks` reports invalid or duplicate ids and keys on non-once blocks. A once block is sent at most once per session per `onceKey` (its `key`, or id plus content hash). `delivered(block)` is the stored form of a turn or once block.

## Open

- Budgets: session stable (proposed 12k tokens) and per turn (proposed 1.5k).
- Recycle conditions: stable drift threshold (proposed 2k tokens), compaction count (proposed 3), cold idle (agent-center uses 60 min / 128k context).
