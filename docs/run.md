# agent-run

`@rien7/agent/run`: one agent's loop. A run reads as one inbox reader, through one context conversation, with one runtime session at a time and one turn at a time.

| Who | Does what |
| --- | --- |
| agent-inbox | What is new, who read what, speaking, sync with outside chats |
| agent-context | Packing the prompt; opening, resuming and recycling the session |
| oar | The runtime session: steer, abort, events |
| **agent-run** | When to wake and for which streams, the turn's life, the tools' scope, notices during a turn, what follows a turn, stop, watchdog, recovery, background work |

## Decisions

1. **One way in.** Everything that reaches the agent from outside is an inbox entry: people's messages, a worker's report, a rule firing, a card's answer. The run has no `deliver(text)`, so waking is decided in one place, and every input is in the record and survives a restart. The agent's own unfinished work is not outside and does not go through the inbox. The run carries it, in its store: what comes next (a follow-up a turn policy asks for, the resend of a failed turn, a recovery; decision 8), and background work in the runtime (decision 10).
2. **One run per agent.** One reader, one context conversation, one session at a time, so context across streams is continuous. A worker is another agent, with its own run.
3. **Waking is a pure function.** `decide(items, state, now, policy)` returns a wake (its focus and reason), when to decide again, and the streams it parks.
   - Each item is `person`, `agent`, `auto`, `never`, `parked` or `screen` by `classify`. Default (`defaultClassify`): an unread entry waiting on you (`waitingUnread`) → `person`, or `agent` when only other agents wrote those; otherwise `never`. What was read and still waits stays in the inbox, and wakes nobody again. Entries that say how they wake (`wake` in `inbox.md`) go by that: those that do not come first, so what a person or an agent waits with is never held for the rest; then `auto`, then `screen`; `never` wakes nobody. A host that writes events into a person's chat (a rule that fired, something a plugin was told) marks them `auto` or `screen`, and its own `classify` stays as it was.
   - Person items wait for a burst to end: quiet for 2 s, at most 8 s after the oldest. They are never capped and ignore quiet hours.
   - Agent items wait for a burst to end too. They honour quiet hours and `agentPerMinute` (a ceiling on cost; none by default, the kit's `agentPeers` sets 30), and neither meet the hourly cap for auto wakes nor use it up. What keeps two agents from answering each other forever is the budget of the kit's `agentPeers`.
   - `parked` is `never`, and not told during a turn either.
   - Auto items honour quiet hours and at most 6 wakes an hour, which guards against event storms.
   - Several runs can share the two ceilings (`agentPerMinute`, `autoPerHour`): each gets the same `counts: wakeCounts()`. A run sets its wake aside there as it decides, so two that decide at once do not both take the last one; one given back (the screen woke nobody, or the run was closed before the turn began) goes to a run that waits for it. Each keeps its own wakes in its record and says them as it starts; `counts.used(conversation, record.wake)` says those of a run that is not running.
   - Loop guard: a stream woken 3 times while the reader's position there did not move is parked until it grows.
   - Focus: at most 3 streams per turn, person ones first, then agents', which keeps the context budget and the agent's attention.
4. **A turn commits only what the runtime took.**
   - The engine sends the turn; the inbox source puts the focused streams' new entries in its context.
   - Once the runtime accepted the turn, the source's `commit` marks them seen, and the turn becomes the tools' scope: `scope()` returns `{ reader, stream, turn, read? }`, or null between turns.
   - `read` is what the turn was given, one span of seqs per stream (`Turn.read`): the focused streams' unread entries the source showed (its `commit` returns them), a chat's messages in the turn's text and those steered in later. It is stored with the turn, so a resend after a restart has the same; a follow-up carries its parent's.
   - A send the runtime refused commits nothing, so the entries stay unread and wake it again; the loop guard bounds that.
   - A turn that fails as `refused` (`runDefaults.run.refusedFailures`: the runtime refused how the session was to be opened, an adapter's tag, as `asRefused` in `@rien7/agent/oar`) is not tried again as it is: its streams are parked at once (`refuse`), held as `refused` with the turn's reason in `why`, until something new comes in them. A run that starts (another runtime, other settings) lets go of them (`unrefuse`) and tries each once.
5. **During a turn: notices, not content.** New entries for the reader are batched for 300 ms and steered in as one notice (which streams, how many, how many wait on you), then marked told. Without steer, they wait for the next decision. The `notice` event says which streams, and whether it was steered; in chat mode, where the texts themselves are, also which entries (`read`).
6. **After a turn: policies, and the engine's idle point.** The first policy that answers wins; what it asked for begins after the idle point.
   - `answerReminder` (on by default) reminds once when a turn ended with focused streams that waited on the reader and got neither a post nor `inbox_done`. A stream where only other agents waited is left alone: replying to an agent is optional. A follow-up is never reminded again.
   - `retryTransient` (on by default) resends the same turn for `rate_limited`, `overloaded`, `provider` and `runtime_exited`: at most 3 sends, after 30 s, then 2 min. The same id makes the engine replay the recorded text verbatim. Auth and quota failures are not retried, nor is `input_too_large`: the same text would meet the same context.
   - `resendOverflow` (on by default) is for `input_too_large`: the turn goes on in a new session, under the same id and at once, at most once per turn (`Turn.renewed`, counted before the session is replaced, so a restart in between makes no room for another).
     - The engine replaces the session (`RunEngine.renew`), and the new one is told everything the turn already did (`context.md`, "A turn that goes on in a new session"). A resend is safe only with that list, so the engine refuses when it cannot give it, and when the session was new and the turn had done nothing: then the turn's own input is too large.
     - Refused, the turn fails as any other: the next policies are asked, `TurnEnd.reason` ends with "not sent again: …" and why, and the engine's idle point follows as always. It is skipped only for a session that was just opened for this. A second overflow fails too.
     - What was steered into the turn is not in its text. It is made unread again (`Turn.steered`) and steered into the new session.
     - What this protects, and what it only shows, is in `kit.md`, "Receipts".
   - Posting the agent's last text on its behalf is not a default: that text is often its reasoning.
7. **Stuck turns.**
   - A turn quiet for 15 min is stopped as `stalled`. The watchdog pauses while the runtime waits for an approval; `onApproval` hands the request to the host. The `stalled` event says what was observed: how long the runtime was not heard (`quietMs`), and what was heard last (`last`: `turn_started` when nothing came at all, `approval_answered` when nothing came after the answer).
   - `stop()` aborts. An abort that does not end the turn within 3 s replaces the session, as does a runtime that exited.
8. **Recovery.**
   - Only the turn in flight, what comes next, the wake memory and the runtime's background work are stored (`RunStore`); everything else is in the inbox.
   - The wake memory keeps to what is open. Each decision drops the strikes, the parking and the screening window of a stream the inbox no longer lists for the reader (`forget`).
   - After a restart, a committed turn is resent once with its id. An unconfirmed one is dropped: its entries are still unread.
   - **What comes next is stored too** (`RunRecord.next: { turn, at }`): a resend, a follow-up or a recovery, as the turn that will be sent (its id, `attempt`, `reason`, `focus`, `note`, `parent`, `read`), and when it is due. A record without it has nothing to come.
     - It is written in the save that ends the turn before it. Until that save the record keeps the ended turn, and no other turn of the run's own begins, so a restart finds the one or the other.
     - A new run takes it up as it was (`recovered`, `restored`): overdue, it goes at once; else at its time, and what comes in waits behind it. It is the same attempt: a restart before it was sent uses none up.
     - It leaves the record in a save just before it is handed to the runtime. A run closed or cut off earlier, while the session opens say, still has it to come.
     - **Never twice.** Once it is handed over, the rules above hold: confirmed, it is a committed turn; unconfirmed, it is dropped, because the runtime may have it. That is the one gap: cut off within the send itself, a resend or a follow-up the runtime did not get is lost.
9. **Background work.** `background(name, task)` runs while idle, such as memory upkeep. A due turn aborts it, gives it 3 s, then replaces the session. `cancel({ name, startedAt? }, { by?, reason? })` aborts it for someone. The event is then `cancelled`, not `preempted`: no turn took its place, and somebody did it, who is named. Both are followed by `ended` once it has stopped. The next idle work waits for that, and a turn that comes due meanwhile gives it the same 3 s, without a `preempted`.
10. **The runtime's own work.** A runtime can work beside a turn: a command or sub-agent in the background that outlives the turn that started it.
    - **A turn is whatever the runtime runs.** A turn the runtime begins itself, without a send (`runtime_turn` from the driver; oar's `turn_active` while no turn is open), is the run's turn like any other: `reason: "runtime"`, `native: true`, with the tools' scope, the watchdog, the policies and the journal. It is never resent, because there is no text of ours to send again.
    - **Ending work owes a turn.** The run tracks the background tasks it saw start (`task_started`; foreground and ambient ones are left out, since they end inside their turn). When one ends (`task_ended`), a turn is owed for it. **Any turn that begins after that pays it.** If the runtime brings the work back itself, its own turn pays it. If it does not, after `quietMs` the run begins a `runtime` turn that says what ended (`runtimeText`). A turn begun for something else also says it. The results themselves come from the runtime's own tools.
    - **Running work goes with its session.** The tasks and what is owed are in the run's store. Tasks still running when the run starts again died with the runtime process, so the next turn says they were lost. The same goes for those running when the process exits, or when the session is replaced (one that did not stop in time, a recycle: the driver says `lost` for what ran in the session it leaves).
    - **Limits.**
      - Work that ends while a turn is running is still owed afterwards: whether the runtime told the model in that turn differs by runtime, so the run cannot tell. At worst there is one extra turn; nothing is missed.
      - A runtime that reports neither its own turns nor its tasks gets none of this: what it does on its own is invisible to the run.

The numbers are defaults; each is an option.

## What it is doing now

`run.activity()` is a snapshot of plain facts, and `run.on` says each change to it; a listener finds the change in the snapshot already. A listener that throws is ignored: it changes nothing for the run or for the other listeners.

- **`turn`:** the turn with its `state`. `starting`: being sent. `active`: the runtime took it. `stopping`: being aborted. `ending`: the runtime is done with it, and the engine's idle point (a compaction, say) and what follows are being settled; `current()` is null by then, and what comes in waits until that is done. The events are `turn_starting`, `turn_started`, `turn_stopping`, `turn_ending`, `turn_ended`. A send that fails has no `turn_started`. A turn stopped before the runtime took it stays `stopping` when it does: `turn_started` is said all the same, with that state, and it is aborted again, since the first abort came too early. A turn the runtime began has no `turn_starting`.
- **The state and its event are one step.** `turn.state` changes when its event is said, in `current()` too, so what is heard of anything else in between finds the turn as it was last told. A turn the runtime took stays `starting` until what it was given is known and saved (`read` in `turn_started`); an end or a new entry that comes before that is told after `turn_started`. A stop is told at once, so `turn_stopping` can come before it. One that did not stop in time while that was being saved has no `turn_started`. The record is ahead: it has the turn as `active` from the moment the runtime took it, for a restart.
- **`held`:** why unread entries wake nobody now. One `{ stream, by, until? }` per stream, by stream id, as last decided: `burst`, `quiet_hours`, `agent_rate`, `auto_rate`, `screen_window`, `screen_later`, `screening`, `parked` (by `classify`), `loop_guard`, `refused` (with `why`). `until` is when time alone lets go of it. These are the rules of `decide` and nothing else: `weigh(items, state, now, policy)` is the same decision with what it held. A stream whose class is `never` is not held, it wakes nobody by design. It is decided again when something comes in, when time lets go, and when the reader's `seen` moves on a stream that is held (it was read elsewhere in this process; another process's reading shows at the next decision). During a turn the list is empty, since nothing is decided then: the turn is why.
- **`next`:** a resend, a follow-up, a recovery or an owed turn, and when it is due, also one a restart brought back. What comes in before a resend or a follow-up waits behind it.
- **`due`:** when it decides again by itself: `next`, or the first `until` in `held`. A time that is not after now means that it is deciding, or starting and still reading its record: an entry came in, say, and what follows is not known yet. Absent: nothing is due, or there is a turn. It has no event of its own. A run without `turn`, `due`, `tasks` and `background` has nothing to do until something comes.
- **`approvals`:** the runtime's requests, until `approval_ended`: answered, withdrawn, or over with the turn they were asked in (`turn`). One asked between turns has no `turn`, and a turn's end does not end it: it is over when it is answered or withdrawn, or when the idle runtime reports an end or its process is gone.
- **`tasks`, `background`:** the runtime's background work (decision 10) and the idle work running (decision 9). The idle work is `cancellable`, or `stopping` once it was aborted. The runtime's is too where the driver has `stopTask`: `cancel({ taskId })` asks the runtime, the `task` event `cancelled` says who did, and the task ends when the runtime says so. If it does not agree to, `error` says so and `started` is said again. Without `stopTask` it is neither, and `cancel` says `not_cancellable`.

**`close` ends the stream of events, and the snapshot is empty from then on.** Nothing is said to end because of it: a turn that was running or starting gets no `turn_ended`, so whoever follows the events alone takes everything as over when it closes the run. What was under way at that moment can still be heard, such as the `turn_started` of a send the runtime took while the run closed.

## Screening

Entries not addressed to the agent (outside events, a group's other talk) can be screened before they cost a turn. `wake.classify` returns `screen` for such an item, and the run's `screen(items, signal)` gives one verdict per stream: `wake`, `{ wake: true, why }`, `skip` or `{ laterMs }`. Without a `screen` option, these items never wake the agent.
- **Gathered.** A stream's screen items wait `screenWindowMs` (default 30 s) from when they were first seen, and are screened together, in one call. Quiet hours and `autoPerHour` hold them too, because a screened-in wake is an `auto` wake.
- **`skip` marks them read for the reader.** `seen` moves past them, so they never pile up as unread. They stay in the record: `inbox_read before=` pages back through them, and recall finds them.
- **Told once.** The stream's next turn, whatever woke it, gets one note with how many entries were let pass, up to which `#seq` and how to page back, plus the last `screenContext` of them (default 3). A wake with `why` is told too, at that turn: the screen's last five reasons for the stream (`InboxText.woken`), newest last.
- **Remembered for 500 streams** (`runDefaults.run.keepScreened`). A stream that never wakes the agent would keep its note for ever, so beyond that number the ones screened longest ago are forgotten: the reader is not told of those entries, and still finds them in the record.
- **Failures.** A screen that fails gives `screenOnError` (default `skip`). One that takes longer than `screenTimeoutMs` (default 30 s, past the judge's own deadline) is aborted: what it has decided by then counts, and it can mark the rest `later`. One that still has not returned after `graceMs` gives `screenOnError` for every item. `judgeScreen` judges up to `concurrency` items at once (default 4); a call cut off by the abort counts as a transient failure. The run emits `screened` with each stream's verdict and the error, and the kit's journal keeps these (`journal.screens()`). Closing the run aborts a screen in flight and drops its verdicts: its items stay unseen, and nothing is emitted.
- **After `close`, no turn starts**, whatever was about to start one (a wake, a follow-up, a resend, a recovery); a send the runtime takes while the run closes is aborted.
- **Never screened:** a direct chat, a mention, a reply to the agent's own entry. Those wake as before, because `classify` sees `waitingUnread`.

`judgeScreen` in the kit makes a screen from a judge (`judge.md`).

## Chat mode

`createRun({ chat: streamId })` is for an agent people text, like messaging a contact. The person texts; the agent answers with as many messages as it wants (`message_post`, one call per message), at the moments it chooses, or with none. Its own output text is not sent: it is its thinking. The agent is told so, once per session (the inbox source's `inline` block), and in a line after each turn's messages (`inboxText().answer()`; empty: no line, as for a crew's worker).

- **Input:** the chat's new messages are the turn's own text, as they were written, one per line with the time, attachments named. Images among the attachments go with it (`image(attachment, { stream, seq })` maps one to a path; default: an image media type with an absolute path as uri). Give the inbox source `inline: () => [chat]` so the messages are not repeated in the context; the chat's recent read messages still repeat once per session.
- **What goes with a text** (`carry(entries, turn)`): something the host has for it, such as a skill it asks for, follows the messages, in the turn's text and in a steered one.
- **During a turn:** a new text is steered in as it is, and counts as read. One at a time: what comes while the runtime is still taking one follows in the next, so none goes in twice. A turn sent again to the same runtime waits for what its first send is still steering in: with the chat's texts for a text, with notices for a notice. Once that runtime is gone, what it had not taken goes to the next. Texts that could not be read are tried again in the turn, later each time; a new entry has it tried early, once in each wait. Where the runtime cannot steer, it waits for the next turn; a post written before the agent saw it is held (`held`) so the agent can reconsider.
- **A steer that was lost:** a runtime can take a text and then drop it, or end the turn without it. The driver says so (`steer_dropped`), and the run takes the reading back: the entries are unread again, the turn's `read` no longer has them, and they wake a turn of their own. The run's `steer_dropped` event names them. It can come after the turn's end. A lost notice needs nothing: its entries were never marked read.
- **Replies:** the tools' default target is the chat. No reply is a choice: `inbox_done`; a turn that ends with neither is reminded once.
- **Bursts** end sooner: `quietMs` 300, `maxWaitMs` 2000, unless `wake` sets them.
- Other streams (a task's reports, say) are still woken for, and named in the turn's text after the chat's messages.

## Crew

`@rien7/agent/run/crew`: a lead agent hands work to workers that run on their own, so it keeps talking while they work. It is built from the inbox and runs; it stores nothing else.

- **A task is a stream** (`kind: "task"`): the lead, its worker, and the crew (a `system` member). Nobody else is in it. The lead's messages there are the worker's instructions. What someone else says to the worker, and what people answer it, the crew writes there in their name and their words; what it asks people, the crew asks where the task came from (below).
- **A worker is another agent** with its own run, in chat mode on the task stream: the brief and later instructions are its turns' text, steered in while it works. The host starts it: `start({ task, conversation, policy, observe }) → { stop, close(options?) }`, resolved once it runs. The crew says when, and gives the worker its report reminder (`policy`, first among its turn policies) and what it watches (`observe`, every event of the worker's run); it never runs the worker itself. The kit builds a full agent (`createAgent`); without the kit, `startWorkerRun(request, { inbox, engine, driver, source?, store?, run? })` runs a bare one. Its context conversation is `task:<id>`. `workerSource()` tells it its task and how to report (stable).
- **Its lead is an agent, and not optional to answer.** What waits on a worker wakes it as a person's message would (`workerClassify`), and it is not told that a reply is optional (`workerText`).
- **One level.** Workers do not start workers: only the lead has the task tools.
- **Origin.** `task_start` records the stream the lead started the task from (`Task.origin`, in the brief's data). People are asked there on the worker's behalf: its approvals, and its questions.
- **Filed under.** `Task.mount` is an id of the host's that a task was started under: the lead's scope has it (`LeadScope.mount`), or `create({ mount })`. It is in the brief's data, so it lasts as long as the task's record. The lead's list shows it (`mountName` words it) and is of one where the scope of the call has one. The crew does nothing else with it.
- **Tasks of a run.** One lead can have several conversations that are kept apart (`kit.md`, "Several runs"). `Task.run` is the one a task was started from: the lead's scope has it (`LeadScope.run`), or `create({ run })`; absent, the main one. It is in the brief's data. A run lists, instructs and stops its own tasks, and another's is `not_found` to it; the main one has them all, and its list says whose each is. `leadSource(run)` is the list of one, `runOf(stream)` whose a task's stream is.
  - What the main one says to another's task is written whatever was said there since, as it moves nothing of what that run has read. A stop by it is written by the crew, so the run that started the task is told.
  - Such a task's questions are that run's to answer, and are not put to people: it was not given who may be asked.
- **Reports** (`task_report`):

  | Report | Entry | Wakes the lead |
  | --- | --- | --- |
  | `progress` | event | no: it shows in the lead's task list |
  | `question` | event | when it is the lead's to answer ("A worker's question", below); not when people are asked |
  | `done` (the complete result) | event | yes |
  | `failed` | event | yes |

  A stop by anyone but the lead is written by the crew as `cancelled`, an event too, and wakes the lead the same way.

  Reports are events, so they never wait on anyone and any inbox `awaits` works; `taskClassify` wakes the lead for the last three and for `cancelled`. A report other than progress is held when someone wrote to the worker since it last read. Whether to tell the person of a result, and what, is the lead's call. A question that is the lead's stays in its task list (`leadSource()`, `[question, …] · asks: …`) until it answers with `task_send`.
- **The lead's tools:** `task_start({ title, brief, from? })`, `task_send({ task, text, from? })`, `task_stop({ task, reason? })` and `task_list({ all? })`. A task's whole exchange reads with `inbox_read` on its ref.
- **People's words go as written.** The worker is not in the origin, so a brief that retells what people asked loses their words and their files. `task_start` and `task_send` add the entries they come from after the lead's text, as written (`text.quoted`), with their attachments:
  - by default, what people said in the turn's stream in this turn (the run's `read`), less what the task was already given from there, so a `task_send` in the same turn does not repeat the brief's;
  - `from: [seq, …]` picks other entries of that stream (messages or events, not retracted), `from: []` none; an entry that is not there fails `invalid_input`;
  - the newest within `quote` (default 10 entries, 4000 characters; one too long alone is cut) go, and the result says how many were left out;
  - the entry keeps `data.quoted: { stream, seqs }`. `crew.create({ …, quote })` and `crew.send(task, text, { quote })` do the same for a host, which names the entries itself.
- **Lifecycle:**
  - At most `max` workers (default 3) run at once; the rest queue.
  - Done, failed and stopped tasks release their worker, for good (`close({ forget: true })`): the turn it was in and what it still had to come (a resend, a follow-up, one a restart brought back) leave its run's record, so none of it is sent when the task is reopened. A worker of a host's own passes the option on to its run's `close`. Closing the crew does not forget: its workers go on at the next start.
  - A worker whose turn ends without a report is reminded once; if it still has not reported, or its turn failed for good, the crew fails the task (an event by `crew`).
  - Not while it waits on a person: an entry with `taskWaiting(id)` as its data in the task stream makes the task `waiting` (no reminder, no failure, `[waiting, …]` in the lead's list) until one with `taskResumed(id)` arrives there. Whoever asks for the worker writes them (the kit's approvals do); the crew only reads them.
  - Stopped from elsewhere: an entry with `taskStopped(by?)` as its data (`task: "cancelled"`) stops the task, whoever writes it except the lead. Its worker is stopped and the timeline shows `stopped` by `by`. Its key is `taskEndKey` ("A round of a task ends once", below). A person's "deny and stop" on a worker's approval writes one, and so can a UI. It wakes the lead, as every stop that is not its own does.
  - `start()` picks up unfinished tasks after a restart. A worker with nothing to wake it is told the task was interrupted.

**Someone else tells a worker something.** `crew.send(task, text, { by })` is a message from `by`, a person in a UI say, and not from the lead:

- **In the record it is theirs.** The crew writes it, as it writes a stop that is not the lead's: a message by `crew` that mentions the worker, with `data: { by, name?, said }` (`said`: their words alone). The worker reads `text.instruction(by, said)`, "From …:" and their words. `name` is the one the task's origin has for that member. The timeline shows `instruction` (or `reopened`) by them, with their words as `text`.
- **To the worker it is as the lead's:** it wakes it, is steered into a turn that runs, holds a report written without having read it, and reopens a finished task.
- **The lead is told, not woken.** Its task list shows it (`· told by …: …`, the last three since the lead itself last wrote there), and the task's stream has it. Its next `task_send` there is held once, with what was said, unless it has read it: so it does not contradict it unknowingly. `taskClassify(base, on)` with `instruction` in `on` wakes it.
- **Written or not, the result says so** (`AppendResult`), as it does for the lead. By default it is always written: a person has no cursor in the task's stream, so nothing in the record tells what they had seen, and what they say is to reach the worker. A host that knows passes `basis`, the seq of the last entry they were shown. If since then the worker asked, finished or failed, or someone else told or stopped it, the result is `held` with those entries, and nothing is written. Progress does not hold it. The crew looks right before it writes; a report written in that very moment is not seen.
- Without `by`, or with the lead's id, it is the lead's, on what the lead has read, as ever. `crew.send(task, text, quote)` still works. Who may say something to a worker is the host's to check.

**A worker's question** (`task_report({ status: "question", text, options?, recommended?, freeText? })`) goes to the people of the task's origin as the worker wrote it, under a line that says which task asks (`text.asking`), if the crew was given a way to ask them (`createCrew({ questions })`; the kit's `questionAsks(inbox)`, on by default there) and is started. `freeText` says whether other words than the options answer it (default true).

| | In the task's stream | In the origin |
| --- | --- | --- |
| Asked | the report, by the worker: `data: { task: "question", question: { text, options, … }, task_waiting }`. The task is `waiting` | the ask, by `crew`, in the worker's words |
| Answered by a person | by `crew`, mentioning the worker: `text.answer(by, said, question)`, `data: { by, name?, said, answers, reply, quoted, task_resumed }`, with the files they gave. The timeline shows `answer` by them, their words as `text` | their reply; the ask is closed as answered |
| Answered by the lead (`task_send` with `answers`), or by someone a host speaks for (`crew.send` with `by` and `answers`) | that message, in `text.answer`, with `said`, `answers` and `task_resumed`. The timeline shows `answer` by them | the ask is closed as answered, by them |
| Its round ends (done, failed, stopped by anyone) | the end | the ask is closed, and says that the task is over and how |

- **An answer says what it answers.** `answers` names questions by id: `task_send({ answers: [id, …] })`, `crew.send(task, text, { answers })`. The ids are in the lead's task list and in `Task.asked`. A message without it is one more instruction, whoever sends it: the worker reads it, and the question stays open and the task `waiting`. One message can answer several, and only those it names.
- **One answer counts: the first written in the task's stream.** It has the question's key (`answer:<id>`), and the inbox takes a key once. A person's reply that comes second changes nothing. A message that names a question which is over is not written: `held`, with the entry that ended it. An id that no question has is an error. A person's reply that is in the origin already goes before an answer sent after it.
- **The lead is not woken** by the question or the answer. Its task list shows `· asked people (<id>): …`, then `· answered by …: …`. `asked` and `answered` in `taskClassify`'s `on` wake it.
- **Where people cannot be asked, the question is the lead's,** with its options in the text, and wakes it: a task without an origin, an origin with no person in it, one that is gone when it comes to asking, and a crew without `questions`. A crew started again without `questions` hands the lead what people were still asked.
- **What is due is read off the record,** by an inbox consumer (`crew/<lead>`): asking, passing an answer on, closing. A process that went away before one of them leaves it to the next: an answer given while none ran is there before the worker starts. A worker that waits for an answer is not told that it was interrupted.
- **A question that is over says so where people are.**
  - The ask's edit says how it ended. In a chat that could not be shown it (its delivery failed: a bridge without `edit` fails it as `unsupported`, and nothing shows there), the crew says the same in reply to the ask, in that chat alone. Not when a person's reply answered it, since that is there to read. This follows `sync_failed`, so it is said by the process that syncs; what a restart lost is still said to whoever replies.
  - A person who replies to a question that is over is told, in reply: `text.late`, that someone answered already and what, or that the task ended and how. Every such reply is told once, also one made while no process ran. It goes to neither the worker nor the lead.
- **At the moment of the end:** an answer that was accepted as the task ended can be written after the end. It answers nothing: the ask says closed, the person is told so, and the worker reads it only if the task is reopened.
- Several questions may be open at once, each with its own ask and id. A question that is the lead's has no id: the lead's next message answers it, and what someone else tells the worker does not.

**Reopening.** A message to a finished task (done, failed or stopped) reopens it. `task_send` to it, or `crew.send`, writes the message with `data.task: "reopened"`. The task queues again, and its worker comes back on the same conversation, so it picks up where it left off and reports as before. A worker that is still being released is waited for, so there is never more than one on a task. When that one had read the message already, the crew gives it to the next again, after the text `reopened` (the timeline shows `restarted`), as its turn is forgotten.

**Watching a task.** The task stream is its record, so a UI reads it without being a member (`history` asks for no reader; who may see a task is the host's rule, such as whoever sees its `origin`). `crew.timeline(task, { before?, limit? })` reads it as items `{ seq, at, kind, text, by, options?, quoted? }` (`options`: a question's; `quoted`: the entries a brief or instruction quotes, or where an answer was given): `brief`, `instruction` (what the lead, or someone else, told it later), `answer` (a person's, to a question people were asked), `progress`, `question`, `done`, `failed`, `waiting` / `resumed`, `stopped`, `restarted`, `reopened`. Metadata and text only, no tool calls. A person stops a task with `crew.stop(task, reason, { by })`, which the timeline shows, and which wakes the lead: it may have told someone the work is under way. It resolves to whether this stopped it: `false` when the task was over already. The crew writes that entry. Without `by` it has no `data.by`, and the timeline shows `crew`: the host did it, and no member is named. The lead's own `task_stop` is written by the lead and wakes nobody. A person tells the worker something with `crew.send(task, text, { by })`, or says it to the lead, in the origin.

Options:
- `profiles` (name → description): the lead picks one at `task_start({ profile })`, and it is kept in the brief's data;
- `choose`: the profile when the lead names none;
- `prefix`: the tool names;
- `text`: the reminder, resume (after a restart), reopened (handed on to the next worker), worker and quoted texts; what a worker reads from others (`instruction`, `answer`), a question's `options`, which task asks (`asking`), how an ask ends (`answered`, `unanswered`) and what a late reply is told (`late`), and the lead's list (`listAsked`, `listTold`);
- `questions`: how people are asked what a worker asks (`AskPeople`); none: the lead answers;
- `quote`: `{ max?, maxChars? }`, how much of what people said goes with a brief or an instruction;
- `taskClassify(base, on)`: what of a task wakes the lead (`TaskNews`; default `question`, `done`, `failed`, and `cancelled`: someone else stopped it). Off by default: `asked`, `answered`, `instruction`. `taskNews(data)` says which an entry is.

**A round of a task ends once.** A round goes from the brief, or from the message that reopened the task, to its end: the worker's `done` or `failed`, the crew's own `failed`, or a stop by anyone. Every entry that ends it has the same key, `end:<seq the round began at>` (`taskEndKey(inbox, task)`), and an inbox takes a key once. So of a report and a stop at the same moment, the first written is the end. The other finds it there and writes nothing:

| Came second | What it gets |
| --- | --- |
| `crew.stop` | `false` (`agent.cancel`: `already_over`). Nobody is stopped, and the lead is not woken again |
| `task_stop` | ok, and the text says that the task had ended, and how |
| `task_report` with `done` or `failed` | `conflict`: the worker reads that the task was stopped and that its report was not sent |
| the crew's own `failed` | nothing: the worker is released as after any end |
| "Deny and stop" on a worker's approval | the refusal is told in the task's stream, as a plain "Deny" is |

- **The round is the one that was looked at.** The key comes from the record as it was when the end was decided on ("Deny and stop": when the approval was asked). A stop meant for a round that has ended does not end the next one, and a reopened task has a key of its own. Reopened twice at once, it is one round, from the first.
- **What does not end a round has no such key:** progress, questions, waiting and resumed notes. One that was on its way when the round ended is in the record after the end, and the task stays over.
- **A host that writes `taskStopped()` itself** gives the entry `key: await taskEndKey(inbox, task)`, read when it decides to stop, and takes an `InboxError` `conflict` as "over already". Without the key the entry still stops the task, and can come after another end.
- **Records from before** have ends without a key and read as they did.
- `basis` could not do this: it holds a message for newer messages, and ends are events, which are neither held nor counted.

Wiring: give the lead's run `wake: { classify: taskClassify() }`, its tools `crew.leadTools()`, its context `crew.leadSource()`, and each worker, in `start`, `crew.workerTools()` with `crew.workerSource()`, `chat: task.id` and the request's `policy` and `observe`.

## API

```ts
const run = createRun({
  reader, conversation, inbox, engine, driver, source?,
  wake?, counts?, policies?, store?, text?, words?, chat?, image?, carry?, onApproval?,
  watchdogMs?, noticeMs?, graceMs?, tickMs?, recoverAttempts?, now?, id?,
})
run.start() / stop() / close({ forget? }) / poke()   // forget: no turn of it comes again at the next start
run.pause(paused)  // true: no turn begins, and the running one is told of nothing new; closed meanwhile, the next start has it
run.scope()        // for toHostTools(tools, { scope: () => run.scope() })
run.focus()        // for inboxSource({ focus: () => run.focus() })
run.background(name, task) / current() / activity() / on(listener)
run.cancel(work, { by?, reason? })   // "cancelled" | "already_over" | "not_found"; the runtime's, without the driver's stopTask: "not_cancellable"
```

- **Engine port:** `{ open?, send, idle?, renew? }`, which the context engine is. `renew(conversation, messageId)` replaces the session for that message's turn to go on in, or answers `{ ok: false, reason }` with the session as it was. Without it no turn is moved.
- **Driver port:** `{ bind, events, steer(text, images?, id?), abort, stopTask?(taskId), close }`. It reports `activity`, `turn_ended`, `approval`, `approval_answered`, `exited`, `usage`, `runtime_turn`, `task_started` and `task_ended` for the root agent. Optionally it also reports `model`, one model call: `model`, `provider`, that call's own `tokens`, `startedAt`, `ms`, `stop`, `error`, `output`. The run treats it as activity, and the kit records it (`telemetry.md`). pi's driver reports it; oar reports only running totals, so it sends none. `usage` is a running total since the session was opened here, tagged with the `session`. oar's `total` is used where the runtime has one, because it covers sub-agents; otherwise the root's `tokens`. With both, the root's own part goes as `own`, and the run's `usage` event says what grew outside it (`unattributed`). Optionally it reports `steer_dropped`: a steer it answered true for never got to the model, by the `id` it was given. Optionally a driver also reports `subagent`: what a sub-agent did (its task's start and end, its tool calls, words, model, turns), for observers; the run takes it as activity.
- **Usage and time.** The run takes each session's growth past its last total. It emits that as `usage` events (`turn: null` between turns), and sums it per turn into `TurnEnd.usage`. `TurnEnd.ms` is the time from the send to the end, and `firstOutputMs` the time from the send to the first thing the model put out (words, thinking, a tool call): the driver marks that `activity` with `output`. Output a session repeats before the send does not count. `Tokens.cost` is what the tokens cost in US dollars, summed as they are, and only where the runtime prices them: pi does (`usage.cost.total`: what the provider billed when it says so, else pi's catalog); oar reports tokens and no price, so with it there is none. `addUsage(a, b)` adds two counts.
- **What it posted.** `TurnEnd.posts` is every message the reader wrote while the turn ran, by stream and seq, in any stream; `posted` names the focused streams among them.
  - `@rien7/agent/oar` has `oarDriver({ engine, live, conversation })`. It follows the engine's current session, and on a new session it replays that session's retained events, so a turn that ended before the bind is not missed. A session resumed under the same id (a refresh) is a new one to follow: `live` gives another object for it. A session its host closed while no turn ran did not exit: the driver lets go of it without reporting `exited`, so the run does not recycle what a refresh or a recycle just opened. What the session it leaves had asked, and nobody answered, is reported as `approval_answered`: withdrawn. A prompt the runtime deals with itself (`input_handled`: an extension's command, say) gets no turn there, so the driver reports the turn as completed. One it took and then dropped (`input_dropped`) gets none either: the turn ends `failed` with the runtime's reason, or `aborted` when an interrupt dropped it. It tells a lost steer by its input id: the runtime reports it dropped, or the turn's end names the inputs it covered (`inputIds`) without it. A steer that came too late can open a turn of the runtime's own, so that is waited for (`steerGraceMs`, 1 s). A turn that names no inputs is taken to have covered them all.
  - A runtime whose sub-agents are sessions of their own (codex child threads) reports their records in the same stream, under the child's `sessionId`. Only the root session's facts are the run's: a child's turn ending is not the turn's end, and its words and tools are not the root's trace. Its `usage` is reported under its own `session`, so a turn's tokens include what its sub-agents spent, as claude's total does. Its approval requests and the process exit still reach the run.
  - `/testkit` has `driverContract`; `/testing` has `scriptedDriver`.
- **Words:** what the run says (a turn's text, notices, the default reminder) comes from `inboxText()` of `@rien7/agent/inbox`; pass `words: inboxText(prefix)` (and `answerReminder({ text })` in your own policies) when the tools have a prefix.
- **Stores:** `memoryRunStore()`, and `kvRunStore(kv, key)` over any JSON key-value store, such as a `ContextStore`.
