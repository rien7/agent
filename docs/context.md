# Context

What the model sees each turn, and how it gets into any runtime. Same rules as the memory package: pure core, capabilities by presence, no product copy, constraints in code.

## Pieces

Discussed and built in this order; each depends only on the ones above it.

| # | Piece | Question it answers | Status |
| --- | --- | --- | --- |
| 1 | blocks + delivery | The unit of context and how each unit is delivered | done (`core/blocks`) |
| 2 | budget + pack | Budgets from the window; which blocks go out at which level | done (`core/budget`, `core/pack`, `core/render`) |
| 3 | surface | What a runtime can do, by presence, filled from oar declarations | done (`core/surface`, `/oar`) |
| 4 | ledger + lifecycle | What the session's context still holds; when to refresh or recycle | done (`core/ledger`, `core/lifecycle`) |
| 5 | brief | The handoff written before a session is retired | next |
| 6 | references + recall | Resolve refs to cards; search old conversation after compaction (over `@rien7/agent-index`) | |

## Decisions

1. **Turn context is part of the record.** What goes with a user message is stored with it (`TurnRecord`: message id, the exact text, the ledger entries) and replayed verbatim, never recomputed; on retry the first record wins. Nothing is attached without being stored: context that disappears from earlier messages changes the cached prefix and hides what the model's earlier answers relied on.
2. **Stable context is not rewritten mid-session.** A session keeps the stable context it opened with (`StableSnapshot`). `stableDelta` gives the cumulative change since then, line by line and order-insensitive; it is delivered as a once block. Drift beyond `budget.drift` recycles the session at the next idle point.
3. **Blocks carry content and delivery, not wording.** Framing is the host's renderer; the default renderer is a neutral tag format.
4. **Lower levels, never cut text.** A block has up to three levels: full text, a one-line `summary` (≤ 80 tokens), or a count shared with the other blocks of its source. With a `ref` the full text is one tool call away, so lowering loses nothing; the model never sees half a list it could take for the whole. Without a resolve tool, lowered blocks are reported as not retrievable.
5. **Budgets are shares of the context window** (`deriveContextBudget`), calibrated later from measured `TurnRecord` sizes.
6. **What the context still holds is not re-sent.** A once key already delivered, or a turn block whose content is unchanged since its last delivery, is skipped, as long as the message carrying it is still in context (piece 4 voids entries whose carrier was compacted away, so they go out again).
7. **Tools are never text.** Tool definitions go through the runtime's tool registration (piece 3), not into context blocks. The tool set is fixed when a session opens; changes the runtime cannot take wait for the next open.
8. **Refresh before recycle.** Resuming with the current opening clears stable drift without losing the conversation or writing a brief, where the runtime applies it (at once, or at the next compaction). A new session is only for what refresh cannot fix: no refresh, `turnTotal` spent, too many compactions, cold idle.
9. **The surface declares, the host acts.** Surface functions say what to do (open with this option, refresh, recycle, defer a tool change); the host does it. Per-turn context needs no capability: it is joined to the user's text, so the runtime's own transcript holds it verbatim.

## Budgets

| Budget | Share | At 128k | Caps |
| --- | --- | --- | --- |
| `stable` | 10% of window | 12.8k | The opening context |
| `turnCap` | 1.2% of window | 1.5k | One turn's turn + once blocks |
| `turnTotal` | 12% of window | 15k | Turn + once tokens of one epoch (reset by compaction); when spent, recycle at the next idle point. A trigger, not a budget |
| `drift` | 50% of `turnCap` | 0.77k | Stable drift that calls for a recycle; the delta still fits one turn |

A turn always packs within `turnCap`; `turnTotal` never starves a turn.

## What goes where

| Delivery | Content (high priority first) |
| --- | --- |
| stable | identity and role → owner's instructions → mechanism → environment (time zone) → memory entry note (≤ 2.4k) → notes catalog (≤ 1.2k) → domain, skill and role catalogs |
| turn | time, the turn's source ids, current page, referenced records and attachments, trigger and follow-up events (lowest; summarised first) |
| once | the stable delta, owner edits to memory, changes since the last turn, attention changes, the day's idea, memory health findings |
| not context | tool definitions (surface tool registration) |

## Pack

`packStable(blocks, options)` builds the opening context; `packTurn(blocks, { …options, held })` the context of one message. The pools never lend to each other. Over budget, lowest priority first: blocks become their summary, then counts grouped by source, then leave (a once block is deferred to the next turn, anything else dropped); then blocks are raised back, highest priority first, while they fit. Sizes are measured on the rendered text. The result reports `placed` (with levels), `omitted` (level, ref, retrievable), `unchanged`, `already`, `problems` (malformed blocks are left out), and `delivered`, the ledger entries for the `TurnRecord`. Count-level and summary-level blocks count as delivered: their text is a ref away. When the runtime cannot resolve refs, the ledger treats them as not held.

The stable delta keeps full priority; if it ever does not fit, removed and changed lines go first and the session recycles after the turn.

## Surface

`Surface { opening?: { mode: replace | append, refresh?: immediate | next_compaction }, toolChanges?: full | additions | none, manualCompaction?, compactionEvents?, window? }`. Unknown is treated conservatively: no refresh, tools fixed.

- `planOpening`: the stable text as a session option, or, without one, a once block (`opening@hash`) for the first message, re-sent after compaction like any once block.
- `driftRemedy`: `refresh` (immediate), `refresh_at_compaction` (supply the current opening on every resume; it takes effect at the next compaction), or `recycle`.
- `OpeningState` (`opened`, `resumed`, `compacted`): which opening the model holds; stable deltas are measured against `active`, and a `pending` opening becomes active when a compaction completes.
- `planTools`: tool changes that apply now and those that wait.
- `windowOf` / `budgetFor`: the reported window, else the declared one, else 128k.

`@rien7/agent-context/oar` (oar is an optional peer dependency): `surfaceFromOar({ runtime, declaration, prefer })` reads `refusedSessionOptions`, `resumedSessionOptions`, `mcpToolsListChanged` and `manualCompaction`, never runtime names; `openingOptions(plan)`, `composeInput(context, text)`, `onCompaction(session, listener)` (completed only), `observe(session)` (context usage), `hostTools(tools, context)` (this repo's tool definitions as oar host tools for `serveMcpTools`).

Measured in oar 0.159.1 (pinned by `test/oar.test.ts`):

| Runtime | append on resume | replace on resume | tool list changes | manual compaction |
| --- | --- | --- | --- | --- |
| claude | next compaction | next compaction | additions | supported |
| codex | next compaction | immediate | none | supported |
| pi | immediate | immediate | full | supported |

No runtime declares `compactionEvents` yet (unmeasured); refresh at compaction is still safe without it, since until a compaction is seen deltas keep going out and drift past the threshold recycles.

## Ledger

One per session, persisted as JSON (`ledgerToJson` / `ledgerFromJson`) in the host's state store.

- `held(ledger)` for packing: this epoch's once keys and latest turn deliveries the model has in full or can fetch. Lowered blocks the model cannot fetch are not held, so their full text goes out when it fits.
- `recordTurn`: the turn's `Packed.delivered` and tokens; a message already recorded (a retry) changes nothing. `deltaComplete: false` makes a recycle due.
- `recordCompaction`: a completed compaction starts a new epoch and voids every delivery, since the runtime does not say which messages survive; a pending opening becomes active; turn tokens reset; compactions count up.
- `recordResume`: the opening supplied on a resume or refresh (`OpeningState`).
- `deltaBlock(stableDelta(ledger.opening.active, current), { budget })`: the cumulative stable change as a once block in a neutral diff (`@ id`, `- line`, `+ line`), removed lines first; keyed by the whole delta, so a further change sends a new cumulative block.

## Lifecycle

`decide({ event, ledger, surface, budget, drift, observed })` → `none`, `refresh`, `recycle(reason)`, or `wait(due)` when input is queued. Decisions are acted on only at an idle point (a turn ended with nothing queued, or a tick while nothing runs); the brief is written in the background and input arriving meanwhile waits for the new session.

| Due | When |
| --- | --- |
| a marked recycle | e.g. `drift_overflow`: a delta did not fit a turn |
| `compactions` | completed compactions ≥ 3 |
| `turn_total` | this epoch's turn tokens ≥ `turnTotal` |
| `refresh` | drift ≥ `budget.drift` and the opening applies at once on resume |
| `drift` | drift ≥ `budget.drift` otherwise (refresh only at compaction, or not at all) |
| `cold` | on a tick: idle ≥ 60 min and context ≥ 50% of the window (the cache is gone; recycle instead of recomputing) |

## Design choices

Chosen: per-turn context stored and replayed verbatim, first record wins; once state that survives compaction; volatile facts kept out of the opening context, time per turn; tools only through the API, loaded on demand; window-relative budgets. Avoided: memory re-sent whole on every edit; uncapped persona and memory files; ephemeral, unstored context; recall results injected every turn.

## Open

- The brief (piece 5): written by a separate call before recycling (proposed), validated and retried.
- Calibrating token rates from measured usage (`observe`): record first, adjust later.
