# agent-run

`@rien7/agent-run`: one agent's loop. A run reads as one inbox reader, through one context conversation, with one runtime session at a time and one turn at a time.

| Who | Does what |
| --- | --- |
| agent-inbox | What is new, who read what, speaking, channel sync |
| agent-context | Packing the prompt; opening, resuming and recycling the session |
| oar | The runtime session: steer, abort, events |
| **agent-run** | When to wake and for which streams, the turn's life, the tools' scope, notices during a turn, what follows a turn, stop, watchdog, recovery, background work |

## Decisions

1. **One way in.** Everything that wakes the agent is an inbox entry: people's messages, a worker's report, a rule firing, a card's answer. The run has no `deliver(text)`, so waking is decided in one place, and every input is in the record and survives a restart.
2. **One run per agent.** One reader, one context conversation, one session at a time, so context across streams is continuous. A worker is another agent, with its own run.
3. **Waking is a pure function.** `decide(items, state, now, policy)` returns a wake (its focus and reason), when to decide again, and the streams it parks.
   - Each item is `person`, `auto` or `never` by `classify`. Default: waiting on you → `person`, otherwise `never`.
   - Person items wait for a burst to end: quiet for 2 s, at most 8 s after the oldest. They are never capped and ignore quiet hours.
   - Auto items honour quiet hours and at most 6 wakes an hour, which guards against event storms.
   - Loop guard: a stream woken 3 times while the reader's position there did not move is parked until it grows.
   - Focus: at most 3 streams per turn, person ones first, which keeps the context budget and the agent's attention.
4. **A turn commits only what the runtime took.**
   - The engine sends the turn; the inbox source puts the focused streams' new entries in its context.
   - Once the runtime accepted the turn, the source's `commit` marks them seen, and the turn becomes the tools' scope: `scope()` returns `{ reader, stream, turn }`, or null between turns.
   - A send the runtime refused commits nothing, so the entries stay unread and wake it again; the loop guard bounds that.
5. **During a turn: notices, not content.** New entries for the reader are batched for 300 ms and steered in as one notice (which streams, how many, how many wait on you), then marked told. Without steer, they wait for the next decision.
6. **After a turn: the engine's idle point, then policies.** The first policy that answers wins.
   - `answerReminder` (on by default) reminds once when a turn ended with focused streams that waited on the reader and got neither a post nor `inbox_done`. A follow-up is never reminded again.
   - `retryTransient` (on by default) resends the same turn for `rate_limited`, `overloaded`, `provider` and `runtime_exited`: at most 3 sends, after 30 s, 2 min, 5 min. The same id makes the engine replay the recorded text verbatim. Auth and quota failures are not retried.
   - Posting the agent's last text on its behalf is not a default: that text is often its reasoning.
7. **Stuck turns.**
   - A turn quiet for 15 min is stopped as `stalled`. The watchdog pauses while the runtime waits for an approval; `onApproval` hands the request to the host.
   - `stop()` aborts. An abort that does not end the turn within 3 s replaces the session, as does a runtime that exited.
8. **Recovery.**
   - Only the turn in flight and the wake memory are stored (`RunStore`); everything else is in the inbox.
   - After a restart, a committed turn is resent once with its id. An unconfirmed one is dropped: its entries are still unread.
9. **Background work.** `background(name, task)` runs while idle, such as memory upkeep. A due turn aborts it, gives it 3 s, then replaces the session.

The numbers are defaults, carried over from agent-center and Raft; each is an option.

## Chat mode

`createRun({ chat: streamId })` is for an agent people text, like messaging a contact. The person texts; the agent answers with as many messages as it wants (`message_post`, one call per message), at the moments it chooses, or with none. Its own output text is not sent: it is its thinking.

- **Input:** the chat's new messages are the turn's own text, as they were written, one per line with the time, attachments named. Images among the attachments go with it (`image(attachment)` maps one to a path; default: an image media type with an absolute path as uri). Give the inbox source `inline: () => [chat]` so the messages are not repeated in the context; the chat's recent read messages still repeat once per session.
- **During a turn:** a new text is steered in as it is, and counts as read. Where the runtime cannot steer, it waits for the next turn; a post written before the agent saw it is held (`held`) so the agent can reconsider.
- **Replies:** the tools' default target is the chat. No reply is a choice: `inbox_done`; a turn that ends with neither is reminded once.
- **Bursts** end sooner: `quietMs` 300, `maxWaitMs` 2000, unless `wake` sets them.
- Other streams (a task's reports, say) are still woken for, and named in the turn's text after the chat's messages.

## API

```ts
const run = createRun({
  reader, conversation, inbox, engine, driver, source?,
  wake?, policies?, store?, text?, words?, chat?, image?, onApproval?,
  watchdogMs?, noticeMs?, graceMs?, tickMs?, recoverAttempts?, now?, id?,
})
run.start() / stop() / close() / poke()
run.scope()        // for toHostTools(tools, { scope: () => run.scope() })
run.focus()        // for inboxSource({ focus: () => run.focus() })
run.background(name, task) / current() / on(listener)
```

- **Driver port:** `{ bind, events, steer(text, images?), abort, close }`. It reports `activity`, `turn_ended`, `approval`, `approval_answered` and `exited` for the root agent.
  - `/oar` has `oarDriver({ engine, live, conversation })`. It follows the engine's current session, and on a new session it replays that session's retained events, so a turn that ended before the bind is not missed.
  - `/testkit` has `driverContract`; `/testing` has `scriptedDriver`.
- **Words:** what the run says (a turn's text, notices, the default reminder) comes from `inboxText()` of `@rien7/agent-inbox`; pass `words: inboxText(prefix)` (and `answerReminder({ text })` in your own policies) when the tools have a prefix.
- **Stores:** `memoryRunStore()`, and `kvRunStore(kv, key)` over any JSON key-value store, such as a `ContextStore`.
