# Memory and context: design

Status: in progress. Decisions below are agreed; open items are marked.

## Problem

An LLM agent's context is finite and gets lost (sessions end, compact, switch models). Anything that must survive lives outside the context and is read back. Models write unreliable notes, and there is more than one writer (the agent on several hosts, the owner, background upkeep). So a notes system is storage **plus** provenance, upkeep and a budgeted way back into context.

## Decisions

1. **Notes are free Markdown.** No mandated in-text format: no source citations, no `confirmed:` lines, no log lines. The only conventions are an entry note (`MEMORY.md`, highlights the agent curates) and a `notes/` directory. Measured on a production agent, models followed in-text formats poorly (37% of lines cited a source; a structured log file was 15/18 free text; self-reported upkeep stats did not match the diffs), and the rules cost ~2.8k characters of system prompt plus ~430 per turn.
2. **Metadata is kept by the system**, per line, beside the text (`LineMeta`): origin (which turn or job wrote it, on whose behalf), author, `derivedFrom`, event-time anchors (when the source message was sent, not when the note was saved), `confirmedAt`, verdict. It comes from the attribution every write carries, diffed by line identity.
3. **Line identity** is the hash of normalised text (list markers, heading marks, emphasis, punctuation and whitespace removed). Whole-file rewrites and moves keep identities; a new line similar to a removed one records `derivedFrom`.
4. **The agent edits freely** with its runtime's own file tools; no memory-specific tool. Code guards the failure modes instead of prompt rules:
   - one write removing more than **30%** of content characters (moves and edits excluded) is held;
   - an unattended job may not change owner-written lines (a turn may: the owner is present);
   - only `.md`, file count and size quotas.
   Upkeep jobs run as transactions on a staged copy: verify + guard, then one push, else roll back.
5. **References** are `domain:noun/id`, or **short** `alias:<last 10 hex digits of the UUID>` written as Markdown links `[label](m:2d3e4f5a6b)`. Short refs resolve only inside a host-chosen scope and are rejected when ambiguous. Bare short refs are not recognised. Writing references is optional; the system reads them for backlinks and as extra evidence.
6. **Structure stays out of everyday context.** Per-line metadata is never injected; only aggregated health findings are. The only structured exchange with the model is an upkeep job's report, which addresses lines by job-local handles (`L1…Ln`) and is optional (an unparsable report means "nothing confirmed").
7. **One source of truth.** Retrieval indexes (FTS, vectors) are derived and rebuildable; nothing writes facts anywhere but the notes.

## Packages

```
@rien7/agent-context   core: refs (done), blocks + delivery (stable | turn | once), pack, token estimate,
                 handoff brief schema; shell: per-session delivery ledger; references registry; recall
@rien7/agent-memory    core: lines, lineage, links, guard (done); catalog, budget, health, upkeep
                 (plan / verify / advance with applied | nothing | failed), schedule decide;
                 shell: createMemory(ports) implementing context's ContextSource
@rien7/agent-replica   pure sync state machine with spaces, quotas, staging; IO shell; testkit
```

## Open

- Upkeep levels: `hint` (idle-edge nudge with findings) by default, `job` optional.
- Replica: spaces and journal levels; "unknown" vs "empty" state.
