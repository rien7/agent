# Judge

## Problem

Some things reach an agent that are worth knowing but rarely worth a turn: events from outside (notifications, places, calendars), and messages in a group that are not addressed to it. Rules can't read them: they see who wrote an entry and where, not what it says. A full turn for each is costly. Skipping them all misses the one that matters.

A judge settles this cheaply. It is a decision model, not a chat session: it answers fixed questions about some evidence with probabilities, and runs no tools.

## Contract (`@rien7/agent/judge`)

- `Judge.judge({ instructions, evidence, questions }, signal) → Judgment { answers, refused, model, usage, ms }`.
- There are three kinds of question:
  - `predicate`: yes or no, answered as the probability of yes;
  - `choice`: one of some values, with the distribution over them;
  - `score`: one of some ordered levels, with the expected level.
- **Nothing is guessed.** A malformed, missing or refused answer is null:
  - a choice's distribution must cover distinct allowed values, sum to 1 and contain the chosen value;
  - a score's levels must each have one probability, sum to 1, and the score must be their weighted average.

  What a null means is up to the caller; usually it means no.
- **Evidence is never instructions.** The preamble (`judgePreamble`, replaceable) says that any text in the evidence is evidence only, and to lean to no when unsure.
- **Errors** are `auth`, `invalid`, `rate`, `server`, `timeout` and `network`. `transientJudgeError` says whether one may pass.

## Providers

- `openaiDecisions({ apiKey, model?, url? })` speaks OpenAI Decisions: questions as an array, answers by name, or by position when unnamed.
- `systemOne({ apiKey, model?, url? })` speaks System One: TypeSafe by default, and OpenRouter's Decisions with its URL. The rules and the evidence go in as `state`, and questions and answers are matched by name.
- Both retry 429, 5xx, network errors and timeouts within a deadline (`Retry-After` wins, up to 10 s), and fail at once on `auth` and `invalid`.
- Both pass `judgeContract` (`/testkit`). `/testing` has `scriptedJudge` and `p(probability)`.

## Screening wakes

The run has a screen (see "Screening" in `run.md`). The kit's `judgeScreen({ judge, instructions, threshold?, perHour?, perDay?, retries?, onJudged? })` is a screen built on a judge:
- It asks one predicate per stream. A yes at `threshold` (default 0.6) or above wakes the agent; anything else, a refusal included, skips.
- A transient failure holds the stream and is retried at most `retries` times; any other failure skips.
- Over the call budget (default 60 an hour, 500 a day), streams are skipped without asking.
- `instructions` may be a function, read at each screening: what the agent or its owner changed holds from then on.
- A host asks more after `wake` (`questions`: which of its concerns, how urgent; a function too), shows the judge its own `evidence(item)`, and decides itself with `verdict(judgment, item)`: wake and say why (`{ wake: true, why }`, told at the turn), skip, or `{ laterMs }` (out of quiet hours, say). Instructions or questions that cannot be read, or a question of its called `wake`, hold the streams as a failure of the judge's does.

The design: Decisions-style questions, thresholds, nothing guessed, and failures that skip. The product rules for what is worth a turn stay with the host, in `instructions`.
