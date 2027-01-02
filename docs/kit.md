# Kit

`@rien7/agent/kit` puts the packages together into agents without fixing what kind of agent they are.

## What is fixed

An agent is **a member of inbox streams with a run**. It is woken by entries, it speaks by posting (zero, one or many messages), and its own output text is its thinking. That much is the premise; everything else is a choice:

| Choice | Where it is made |
| --- | --- |
| The product's shape (one chat, a team group, many customers, a crew) | Which streams the host creates and who is in them; `chat` puts one stream's messages straight into the turn's text |
| One conversation or several that are kept apart | `runs` (see "Several runs"); without it, one |
| Which runtime | A `RuntimeAdapter`: `oarAdapter` (`@rien7/agent/oar`), `scriptedAdapter` (`/testing`), or your own |
| Where state lives | The inbox, plus one `store` for the rest (see "Persistence"); `contextStore`, `kv` and `runStore` override parts of it |
| What the agent can do and knows | Capabilities: given directly (`tools`, `mcp`, `sources`…) or by plugins |
| What its tools may do | Tool policies and `approve` |

## Tools: one call path

The kit owns the call path; `@rien7/agent/tools` owns the call (see "The boundary with the kit" in `tools.md`). Every kit tool, whoever calls it, goes through `invoke` with:

1. the scope: `TurnScope { agent, conversation, turn, run?, stream?, read?, mount? }` from the run (`run`: whose turn it is, when it is not the main run's, see "Several runs"; `read`: the entries the turn was given, per stream; `mount`: what this call is for, see "Mount points"), then the set's own scope derived from it (null between turns or when a set refuses: `denied`);
2. tool policies, in order: the kit's own hold on calls that widen what the agent may do (see "Widening needs a person"), the host's (`calls.policies`), the participant's (`toolPolicies`, a profile's for workers), the plugins' (`toolPolicies`). All of them see `TurnScope`;
3. a hold goes to `approve({ kind: "tool", … })`; without `approve` it fails `held`;
4. events to `calls.onEvent(event, turn)` and plugins' `observe.tool`.
5. a result longer than its tool's `maxChars` is cut: the model reads its start, and `calls.spill({ text, call, scope })` keeps the whole text where the agent can read it in that turn, returning where (a path in its working directory, say). Without `spill`, or when it returns null or throws, the line after the start says the rest is not kept. A call through `tool_call` is kept once, as `tool_call`'s; the journal's step has `cut` (the whole length).

A `BoundTool` is `{ tool, call(input, { signal?, callId? }) }` with all of that bound. Adapters only carry it (oar: `hostTool`), and `agent.call(name, input, { run? })` takes the same path, so there is no way around the policies.

| Need | Interface |
| --- | --- |
| Many tools | a set with `exposure: "discover"` is behind the catalog (`domain_open`, `tools_search`, `tool_describe`, `tool_call`; options in `calls.catalog`); inner calls meet the policies |
| Many tools that belong together | such sets are listed by domain in every session's stable context: name, number of tools, a sentence. A set's is its `domain: { name, about? }`, else the plugin's name and description; a plugin with several MCP servers has one for each (`<plugin>/<server>`). A set's `instructions` are given when its domain is opened, and not before. `calls.catalog.list` words the list or leaves it out (`false`), and `agent.domains()` gives it to the host. A change of it reaches a running session as any stable context's |
| Tools that change | a set's `tools` may be a function; the plugin calls `ctx.toolsChanged()`. Discoverable ones change at once; carried ones go to `setTools` (a runtime may only see them in its next session) |
| Work longer than a call | `asyncTool(ctx, spec)`: a receipt at once; the result is written into the turn's stream by a `system` member and wakes the agent. Aborted at close, past `jobTimeoutMs` (30 min), or when someone cancels it (`agent.cancel`, see "Activity"). The work does not survive a restart; the record of it does, and the next start writes that it was interrupted |
| Images in a result | `ok(value, text, [{ kind: "image", data, mediaType }])` |
| One plugin used at several places | `mounts` (see "Mount points") |
| Two plugins with the same names | `withPrefix(plugin, "gh_")`; a plugin's own `prefix` option is better when it has one (its texts name its tools). Its tool policies go on seeing its tools by its own names, and another's of such a name as `other:<name>` |
| Names | unique across the agent; a clash throws at assembly |

**Outside the call path.** MCP servers handed to the runtime (`mcp`) and the runtime's own tools (`deny` disables them by name) are the runtime's: kit policies do not see their calls. The adapter must say it `carries` them, or assembly throws. The runtime's permission requests go to the same `approve` (`kind: "runtime"`), and so do its questions (`kind: "question"`). The adapter `describe`s what a request asks, or returns null when it serves the request itself, and it answers through `answer` / `answerQuestion`. A question may also come from an MCP server during a call (`form`: `plugins.md`, decision 14). A runtime or question request carries `answer(...)` and a `signal`, which aborts when the runtime (or the call) stops waiting. `pending` leaves a request open for later, including `agent.answer(requestId, decision)`. With an `approve`, oar sessions open with `approvals` and `userQuestions` set to `"host"`, unless the session options set them or the runtime refuses them.

## Mount points

A plugin may be used at several places of the host's: each with its own data, or its own server. `mounts` says which places there are, what is at each and which are open. The kit knows an id and a name, no more.

```ts
createAgent({
  mounts: {
    plugins: ["notes", "reminders"],   // used by mount point; "host": the host's own tools
    points: () => [                    // read at every turn and every call
      { id: "1", name: "north", open: true, plugins: ["notes", "reminders"] },
      { id: "2", name: "south", open: false, plugins: ["notes"] },
    ],
    param: "place",                    // default kitDefaults.mounts.param; `about(param)` words its description
  },
});
```

- **One tool, one more parameter.** The model sees each tool once, with `place`: the names (`name`, else the id) of the open mount points that have the plugin. Where there is one, it may be left out. Where there are several, a call without it is `invalid_input` and lists them. The tool itself never sees the parameter.
- **The parameter is always called that.** A tool that has a field of that name itself cannot be used by mount point. It is left out, its plugin has a part `tool:<name>` that is `failed` (`field_clash`), and the others go on. A tool of the host's own fails assembly instead, for no part would say it. Give `param` a name that no tool uses.
- **Names are for the model and people; the kit goes by ids.** Mount points may be renamed, and one may get the name another had. A turn's receipts, a call that waits for an answer, that answer, reminders, tasks and references to resources all stay with the mount point they were of (`request.mountParam` is the field of a call's input that has the name).
- **`TurnScope.mount` is the id the call is for.** The set's `scope(turn)` finds the data or the instance by it. The policies, `approve` (`request.turn.mount`), the calls it makes and the `ended` event (`facts.mount`) have it too, so a rule about one mount point is a policy on `scope.mount`. The input that people are asked about has the parameter, also where the model left it out.
- **None open, not usable.** A discoverable tool is then not in its domain or the search, and a domain without tools is not listed. A tool that every session carries stays in its list, and a call is `denied` before anyone is asked. The same goes for a plugin in `mounts.plugins` that no mount point has. A plugin that is not in `mounts.plugins` is used as ever. A name in it that is no installed plugin's fails assembly. Two mount points with one id or name, or a `points` that throws, do not: every call fails and says why until they can be read, and an agent that starts so has none until then. Its turns go on, with the domains as they were last read.
- **What the model is shown.** The domains are listed with the open mount points they can be used at (`agent.domains()`: `mounts`, by name); a list of the host's own (`calls.catalog.list`) is given the parameter's name as its second argument. A discoverable tool's schema lists the names as an enum, as they are when it is looked at. A carried tool's takes a string and is checked at the call, since a session's tools stay as they are.
- **Which of a set's tools** (`ToolSet.mounts`): `as: "one"` (the default) for one mount point each call; `"label"` for tools that may name one and go on without; `"none"` for those it does not concern, such as a cancel by id. `has(tool, mount)` says that a tool is not at every mount point its plugin is at.
- **Approvals stay the tool's.** A lasting grant covers the tool at every mount point, unless the policy that holds it says otherwise: `holdWhen({ onlyFor: (turn) => turn.mount })` has one for each mount point ("Approvals through the inbox"), `everyTime` none. A call run on its answer runs for the mount point it was held for, whatever that is called by then and open or not; where there is no such mount point any more, it is not run.
- **`agent.mountsChanged()`** takes what changed at once and waits for it: servers of new mount points are started, those nobody needs are closed after the calls in flight on them (which it does not wait for). Without it, a turn or a call that finds other mount points begins the same and does not wait. Call it when only a mount point's values changed: the kit cannot see that.
- **Plugins** read them at `ctx.mounts` (`param`, `points()`, `name(id)`, `onChange(fn)`; absent when the plugin is not used by mount point). MCP servers: `plugins.md`, decision 17. `reminders` and `crew` keep the mount point with what they start: `Reminder.mount` and `Task.mount`, given where the call names one.
- **What is not by mount point:** a crew's workers (their plugins are as without `mounts`; a worker's `meta.task.mount` says what its task is filed under), a plugin's skills, sources and hooks, and `context_resolve`, which reads what a reference names: a rule about one mount point's resources looks at the reference.

## Receipts

A turn resent after a restart may do its writes again: the model may not see what it already did. So the kit keeps a receipt for every write call in the turn (in its store, `kv/<agent>/receipts/`):

| Seen before the call | What happens |
| --- | --- |
| nothing | `started`, then run; a success becomes `done` with its result, a failure leaves no receipt |
| `done` | not run again: the recorded result, with a line saying it already ran in this turn |
| `started` in this process | `conflict`: the same call is running |
| `started` by an earlier process, a timeout / cancel, or a failure that says `delivery: "may_have_run"` | `unavailable`, once: it may have taken effect, check first; the next call runs |

- The same call is the same tool with the same input, or the tool's `callKey(input, scope)`. Reads, `idempotent` tools, dispatchers and `callKey: false` keep none (`inbox_read` reads on; `message_post` is already keyed by the inbox).
- Only the current turn's are kept: the next turn's first write starts afresh. Telling the same work apart across turns is the tool's (its own key, its system's).
- `ctx.call.key` is the call's key: `<agent>:<turn>:<tool>|<key>` (`<tool>@<mount>` for a mount point), the same when it is done again. Pass it to a system that takes idempotency keys; that is what covers a crash in the middle of a call.
- When the turn has to go on in a new session, its opening lists what the turn already did (`✓` done, `?` may have happened).
- A held call run on its answer has a receipt of its own, beside the held call and not among the turn's (see "Run on the answer"). It is kept whatever the tool says of receipts, and keeps a failure too.
- **A turn that outgrew the context** goes on in a new session (`run.md`, `resendOverflow`) with its id, so its receipts hold there. The opening lists them with what they came to, beside the trace's list of all the turn's calls. What keeps a call from happening twice differs:
  - **The kit's writes: code.** The same call gets the recorded result. Not with `callKey: false` or `receipts: false`, and not when the model words the input differently: that is another call.
  - **The runtime's own tools and the MCP servers handed to it: the model alone.** Nothing stands between them and a second run; the model sees each call it made and is told not to repeat it. It sees one line per call, not the output. What a runtime's sub-agent did inside is not in the list, only the call that started it. Work it left in the background is lost with the session.
  - When the list may not be complete, the turn is not sent again (`context.md`). A runtime that ends its turns without reporting some of its calls cannot be told from one that made none.
  - A host that does not want this gives `turnPolicies` without `resendOverflow`.
- `createAgent({ receipts: false })` turns the turn's off. The tools of plugins' MCP servers, which the kit serves, are on the call path and have them. The runtime's own tools and MCP servers handed to it (`mcp`) are outside it and have none.

## Approvals through the inbox

The inbox has no approvals (see decision 11 in `inbox.md`). An ask is an ordinary entry and the answer an ordinary reply; what was decided is read off the record when it is needed.

**Asks** (`asks.ts`):
- The ask is an `event` by a system member with `data.ask` (`AskData { id, for, kind, title, task?, options, recommended?, text?, who?, done?, answeredBy?, tool?, apply?, home? }`). It mentions the member it is for, and its text lists the options, so it reads without buttons. `askActions` is the `createInbox({ actions })` that shows them as buttons.
- The answer is a person's reply to it: an option's id or label (any case), or free text when the ask takes it (`readChoice`). `answerAsk` writes one for a button or a host's UI.
- **`recommended`** is the id of the option the asker would choose, for a host to show so. It decides nothing. `askActions` puts it first; the text is unchanged, since how to say it is the renderer's.
  - An option that grants for good can never be it: one marked `lasting`, or with the id `always`. `askBody`, through which every ask is written, throws (and also when there is no such option). An entry written some other way is read without the field (`askOf`, and so `askAt`, `asksIn` and `askActions`).
  - Approvals recommend nothing. A call is held because someone wanted a person's judgement on it, and the kit has none of its own to offer.
- `servedAsks(inbox)` gives them to peers of the bridge protocol as data (`serveBridge({ asks })`, `bridge-protocol.md`, "Asks").
- Who may answer: the ask's `who`, else the stream's people (`mayAnswer`). Agents never answer.
- `decisionOf(ask, after)` is the first reply, in stream order, that is an answer by someone who may give it (only members write, so it stands when they leave the stream); else `closed` when the ask was edited closed, else `open`. Since the stream is ordered, the first answer wins without anyone holding a lock. `askAt(inbox, stream, seq)` reads it from an inbox, however far behind the ask the answer is; `asksIn(inbox, stream, limit?)` reads it for every ask among a stream's newest entries, answered ones too.
- **`openAsks(inbox, { stream } | { member })`** gives every ask still open in a stream, or in all of a member's (an agent's), however old: `OpenAsk { stream, seq, at, by, ask, decision }`, oldest first. Open: nobody who may has answered it, its asker has not ended it (`done`), and it was not taken back. It does not read the history (`inbox.md`, decision 14); the first call on a record does, once. Nothing says "open" but the record: when an answer or the asker's edit comes, the next call is without it. When what answered or ended an ask is forgotten (`wipe`, `purge`), the ask is open again, for this as for `askAt`. `ask.for` says whose work waits.
- The asker edits the ask when it ends: `done: "closed"` when nobody waits for it any more, `done: "answered"` with the outcome as its last line (display only). The edit takes the buttons away.

**`inboxApprove({ inbox, who?, store?, onceMs?, applyMs?, waitMs?, member?, text? })`** returns `{ approve, grants(principal?), revoke(principal, what, { by }), open(), ready, close() }`:
- **Where.** In `request.where`, else the turn's stream. If nobody may answer there, the request is denied.
- **Who.** `who(request, stream)`, else the stream's people.
- **Held tool calls do not wait.** A held call fails `held`, and the model reads `text.held(reason)`: a person was asked; do not call again or work around it; you are told when they answer. The reply wakes the requester when the ask is in its own stream (a reply to a card is for whoever the card mentions). The agent calls again, and the decision is read from the record then: allowed or refused once, for `onceMs` (default 1 h). A second hold of the same call before the answer reuses the open ask. "Always" grants the tool to the request's `principal`, which defaults to the agent.
- **`waitMs`** (default 0): wait this long for an answer before failing `held`, for when someone is right there. An answer inside the window lets the call through; a later one goes the usual way.
- **"Always" is a person's to say.** Where the host lets an agent answer (`who`), its "always" allows that one call and grants nothing for good. The grant is stored only after looking at who wrote the answer, so it does not matter how the answer came: by option, as text, live or read later.
- **Lasting grants are on record.** `grants(principal?)` lists those that stand (`LastingGrant { principal, what, onlyFor?, by?, at?, ask? }`): whom it is given to, what for (`tool:<name>`, or `runtime:<tool, else kind of request>` for a runtime's own requests), who answered, when, and the ask answered (`{ id, stream, seq }`). Facts only; the words are the host's.
  - A grant is stored when the answer is read, before the ask shows its outcome, and not only when the agent calls again. A host that sees the ask's edit (`done: "answered"`) can list it.
  - One that stands stays as it was first given, whatever is answered later.
  - One stored by an earlier version (`true`) still allows, and is listed with its `principal` and `what` alone. Only where a name has a `%` or `|` in it is it asked about again: its key did not say for certain whose it was.
- **A grant can be taken back.** `revoke(principal, what, { by })` resolves true, or false when there was none (nothing is kept then). Narrowing needs no person, so who may call it is the host's to say; `by` and the time are kept in the store.
  - From the next call on, a person is asked again, and may grant it again.
  - Calls it let through already go on, a held call that is being run on its answer included. Stopping work is the run's to do.
  - An "always" answered before it no longer counts, on whichever call. That call is asked about again. One kept to be run on the answer (`apply`) that has not begun is not run: its ask is closed and the agent told, as when it expires.
  - An "Allow" of a single call was not the grant, and stands.
- **`everyTime`** holds (`holdWhen({ everyTime: true })`): no "always" option, and no lasting grant answers them.
- **`onlyFor`** holds: "always" is for the tool with that alone (`holdWhen({ onlyFor: (turn) => turn.mount })`: at this mount point). The option says so (`text.alwaysFor(name)`: "Always allow for …", with the mount point's name at the time). A host with `text.options` of its own and no `alwaysFor` has its `always` and the name: "<always> · <name>".
  - The grant is listed as `what: "tool:<name>@<id>"` with `onlyFor: <id>`, goes by the id under any name, and is taken back like any other.
  - A grant for the tool everywhere does not answer such a hold, nor the other way round. So a policy that gets an `onlyFor` later asks again where the tool was allowed for good.
  - An answer to one call is not one to the same call for something else.
  - A call that is for nothing (no mount point) is asked about every time.
  - An `approve` of the host's own that keeps grants has to look at `request.onlyFor` (`{ id, name? }`), and says that it does with `knowsOnlyFor: true` on the function. Without it such a request comes with `everyTime` as well, so its "always" is not taken for the tool everywhere: people are asked each time, and `agent.on` says so once (`{ kind: "warn", code: "approve_only_for", text }`). `inboxApprove` has it.
  - Wrap an approve with `wrapApprove(approve, (request) => …)`, which answers some requests itself and asks `approve` for the rest, or with `routeApprove`, which changes them on their way. Both keep all that `approve` says of itself (`applies`, `knowsOnlyFor`, `withdraw`, and what is added later). A plain closure loses it, and one that copies `applies` alone loses the rest.
  - A policy that wraps another's hold leaves `onlyFor` out where that hold has none: `onlyFor: undefined` is "limited, to nothing", and is asked every time.
- **Several holds on one call.** Policies' holds are asked in order. A person's answer covers the call, so further holds on it are not asked again; a lasting grant covers only the holds it answers.
- **Deny and stop** (option `stop`, on tool and runtime asks). It refuses the request and stops the requester's work, so it does not try another way.
  - When the ask is elsewhere and the request has a stop mark (`waitMarks.stopped`, which a crew passes as `taskStopped()`), an event with that mark (and `by`: who answered) goes into the requester's own stream. That entry is the stop, so it holds across restarts. With `waitMarks.stopKey` (a crew passes `taskEndKey`), read when the approval is asked and kept with it, that entry has this key: when what it was asked for has ended by then, nothing is stopped and the refusal is told as any other.
  - Otherwise the request's `stop(by)` runs. The kit sets it to the agent's running turn. It lives in memory only, so after a restart the requester just reads the answer on the ask.
  - A held call refused this way is refused on retry, and its requester is not woken to call again.
- **A form an MCP server asks for** (`form` on the question) is one ask for each field, and one more for each answer that does not fit. A person can leave a field that is not required empty, or decline. A form with a secret field is declined: a reply stays in the record.
- **Runtime requests wait in the runtime.** The decision goes to it as it arrives. A request the runtime stops waiting on is closed.
- **Asked elsewhere.** When the ask is not in the requester's own stream (`request.home`, else its turn's), it records `home`. That stream gets a note while it waits and another when it is over: a message mentioning the requester for a held call, which wakes it; an event otherwise. A request's `waitMarks` adds data to both notes (a crew passes `taskWaiting` / `taskResumed`, and `taskStopped` with `taskEndKey` for "deny and stop").
- **State.** `store` keeps lasting grants (one key each, and when one was taken back), which ask stands for each held call (an index into the record: if it is lost, the call is asked again), and the calls to run on their answer. Pass a durable one, such as the kit's `kv`. The runtime requests being waited on live in memory, as the runtime's wait does. What is settled or taken back is deleted from the store, row and all; a `null` an earlier version left in its place reads as absent. A held call is told from another by a SHA-256 of its input, so an answer counts for that input only.

**Run on the answer** (`holdWhen({ …, apply: "on_answer" })`). By default an allowed call has to be made again by the agent. With `apply`, the kit runs it:

```ts
holdWhen({ match: (t) => t.name === "publish", reason: "publishing is confirmed", apply: "on_answer" })
```

1. The held call is kept in `inboxApprove`'s `store` with its ask (`data.ask.apply`): its input as given, its scope, and when it was held. The model reads `text.heldToApply(reason)`: if allowed in time, it is run as made and you are told the outcome; do not call it again.
2. An allowing answer runs it on the agent's call path. Every policy is read again, and a deny wins. The person's answer covers the holds on this call, not those on calls it makes.
3. The outcome, a failure included, is told as an async tool's result is: a message by the `approvals` member in the agent's own stream (`data: { applied, tool, ok, error? }`), which wakes it. A failed call is not tried again.

- **It runs in the scope recorded when it was held**, not in a later turn's: `scope.turn`, `scope.stream` and `ctx.call.key` are those of the turn that made it. Use `apply` only for calls whose input is complete on its own; one that depends on what the turn had read, or on nothing having changed since, is better made again.
- **Once.** Its receipt is in the same store. An answer given while no process ran is acted on when the agent next starts. A run that finished but was not told is told from the receipt. One cut off by a restart is not run again: the agent is told that it may have taken effect.
- **Refused or closed**, all is as without `apply`: the retry is refused.
- Made again before the outcome is told, the call answers `text.applying(tool)` and is not run a second time. With `waitMs`, an answer inside the window lets the call itself through.
- **It expires.** A call is run within `applyMs` of being held (default 24 h), or not at all, also when it was allowed in time and no process ran since. Then it is dropped from the store, its ask is closed (`done: "closed"`), and the agent is told once: expired, call again if it is still wanted (`data: { expired, tool }`). That happens at the moment itself while a process runs, else at the next start. A later answer runs and grants nothing. One that began before is settled by its receipt instead. The window is not `onceMs`, which counts from the answer to the retry: this one has to hold the time a person takes to answer.
- **It ends with the work it was for.** A crew's task that is stopped, by anyone and in any way, ends the calls its worker has kept: each is dropped, its ask is closed, and a message in the task's stream says that it was not run and will not be (`text.withdrawn`, `data: { withdrawn, tool }`). One that was being run then says that it may have taken effect (`began: true`), and its ask stays answered. The lead reads it beside the stop, which wakes it. A later answer runs nothing, and neither does the task when it is reopened: the worker makes the call again if it still wants it. The approver reads the stop off the record, as the request's stop mark (`waitMarks.stopped`) in the requester's own stream after the call was held, so one it missed is acted on at the next start. A worker that is only closed (a restart) keeps its calls.
- **No secret is stored,** so a kept call is in `store` as it was given and does not go through the kit's `secrets`. It is no more private than the turn's record of the same call, and it is deleted once it is settled. A tool whose input has a `secret()` field has ordinary holds, whatever `apply` says: the agent calls again, and reads the ordinary text. So does a call with a token-shaped string in its input (what events mask at every level). Anything else is kept as given until the call is run, refused or expired. If what was kept is lost, the agent is told to call again.
- The agent takes part through `Approve.applies(agent, run)`, from its start until its close. An approve without it (a host's own function) leaves such holds ordinary, silently: the agent calls again, and that is what the text it reads tells it. To change requests on their way, wrap with `routeApprove(approve, (request) => request)`, or with `wrapApprove(approve, answer)` to answer some yourself; both keep it, and a plain closure loses it. A crew's workers have it.
- A tool called inside another tool is not one to run by itself, so its hold is an ordinary one; those called through the catalog are run.

**Widening needs a person.** A tool says which calls narrow or widen what the agent may do (`Tool.leeway`, see `tools.md`). The kit holds every call that widens, each time (`holdWidening`, `everyTime`): no "always" option, and no lasting grant answers it.

- It is always on. A tool that declares nothing is not concerned, so nothing changes for those. Narrowing passes. Without an `approve`, a widening call stays `held`.
- It is asked before any other hold, so the person reads that the call widens. `calls: { widening: { reason?, apply? } }` words it, and can have it run on the answer.
- **Every call on the call path is the agent's.** `TurnScope` has no caller, and `agent.call` runs as the current turn, so there is no call "by a person" to let through: a host's GUI that calls a widening tool through `agent.call` is asked too. A person widens by answering the ask, or through the host's own code (`agent.peers.attention`, say).
- Of the kit's tools, `reminder_cancel` narrows. `remind` is neither: a reminder wakes the agent, and it may do then what it may do now. `agentPeers` gives the agent no tool for its budgets or for attention; a host that makes one declares it `leeway: "widens"`.

**The agent's own asks (`ask_person`).** The agent asks the people in a stream to choose. The tool comes with the `asks()` plugin (`/asks`; `prefix` when the inbox tools have one). The ask is the agent's own message with `data.ask` (`kind: "agent"`, options numbered `1`, `2`, …, `recommended?` for the one it would choose, `text?` for free answers, `to?` for who may answer, who are also mentioned). The tool returns at once. The answer is a person's reply to it, and it wakes the agent like any message, because a reply to a reader's own entry awaits that reader (`inbox.md`). Any of its options can be recommended: they grant nothing in code, the answer is only something the agent reads. Once an answer arrives, the kit edits the ask to show the outcome and take its buttons away (`watchAgentAsks`, an inbox consumer `asks/<agent>`). Nothing waits in memory, and an answer given while no process ran is shown when the next one starts.

**A worker's questions (`questionAsks`).** What a crew's worker asks is an ask too (`kind: "worker"`), in the stream its task came from: written by `crew`, the worker's words as its title, `task: { ref, title }` for the task that asks (its text has that above the words), options numbered `1`, `2`, …, free text unless the worker says no, `home` the task. Any person there may answer. It mentions the worker, so neither it nor a reply to it wakes the agents there.

- **It is a message, not an event as approvals are,** so it goes out to the chats there without a `deliver` of the host's. Buttons come from `askActions`, and peers get it as data (`servedAsks`), as with any ask.
- **An answer is a reply to it.** What a person writes there otherwise is a message to the agent, which can pass it on with `task_send` and the question's id in `answers`.
- **Which answer counts is settled in the task's stream** (`run.md`, "A worker's question"), and the ask's edit shows it: `done: "answered"`, with `answeredBy` when it was not by a reply here (the lead, say), or `done: "closed"` with why. `decisionOf` says `closed` for the last two, whatever replies came. A reply that comes after the end is told so, and so is a chat whose bridge could not show the edit.

Every approval ask is written by the `approvals` system member. Its text describes the mechanism (who asks, which tool, the masked input, the policy's reason) and every text can be replaced. `text.ask(request, input)` gives one ask words of its own, by its tool, its input or who asks: `{ title?, options?: { once?, always?, deny?, stop? } }`, or undefined for the general ones.

- **Only words.** Which options there are, their ids and what each does stay as they are, and `lasting` still marks the one that grants for good.
- **A name that could be taken for another option is not used** (the same as another's name or id, any case): that ask has the names of `text.options`. An answer is read by name or id.

**Deny wins.** `invoke` runs every policy's `before` first. A deny from any of them refuses the call, and holds are asked only when none denies.

## Capabilities and plugins

A capability is something an agent is given: instructions, skills, tools, MCP servers, runtime tools to disable, context sources, resolvers (`Capabilities`). They come from three places, in this order, and go through the same assembly:

| From | How |
| --- | --- |
| The host | `createAgent({ instructions, skills, tools, mcp, deny, sources, resolvers })`. `tools` takes sets (`{ tools, scope(turn), exposure? }`) or single tools, which run on the turn's own scope |
| A crew's worker | `worker` and each profile take the same fields, besides `plugins` |
| Plugins | `setup(ctx)` returns them, with hooks only code can give |

A tool or a source needs no plugin. A plugin is a named bundle with code of its own: storage (`kv`), idle work, spawning, hooks, a lifecycle and an API on its object. Two capabilities with one name (tools, MCP servers) fail assembly.

```ts
interface AgentPlugin { name: string; about?: PluginAbout; requires?: string[]; setup(ctx: PluginContext): PluginParts }
```

`PluginContext`:

| Member | What it is |
| --- | --- |
| `agent`, `conversation`, `plugin`, `inbox`, `runtime`, `now()`, `turn()` | where it is installed; `conversation` and `turn()` are the main run's |
| `turns()`, `runOf(stream)` | the turns of all its runs; whose a stream is ("Several runs") |
| `kv(name?)` | its own storage, under `kv/<agent>/<plugin>[/<name>]/` in the kit's `store` (a `KeyValue`, see "Persistence") |
| `background(name, task)` | idle-time work: the run gives way to a turn (`task(signal)` is aborted) |
| `toolsChanged()` | read the tool sets again |
| `bridges` | the agent's bridges; the kit runs their inbound side |
| `trace(conversation)` | what the agent did: its own as it is now, with every call of the running turn the runtime told of before this; another's as it is stored; null: none |
| `poke()` | decide again whether to wake: something `classify` reads changed |
| `signal` | aborts at close |
| `telemetry` | facts about its own work for the kit's telemetry: `point(type, attrs)`, `span(type, name, attrs)` (`point`, `end`), `blob(text)`, `content`. Types get the plugin's name as a prefix. A record goes into the running turn, else the running idle work, else stands alone. Without `KitOptions.telemetry` it does nothing |
| `work(id, facts, cancel?)` | work of its own under way beside turns, for whoever watches the agent (see "Activity"): what is the case now (`{ title?, status?, tool?, stream?, origin?, agent?, startedAt? }`; `origin`: the stream it was started from, when it has its own), said again when it changes, `null` once it is over. With `cancel({ by?, reason? })` the host can cancel it: stop the work, record its end with `by` the way its other ends are, and return true; false when it was over already; throw when it could not be done or recorded, and it may be tried again. Said again without `cancel`, it can no longer be. `asyncTool` and `crew` do it for theirs |
| `status(id, facts)` | how one of its parts stands now (a server, a skill…), for whoever watches the agent (`agent.plugins()`, `plugins.md`): `{ kind, state, name?, reason?, message?, missing?, tools?, retryAt? }`, said again when it changes, `null` once it has no such part. With a third argument, `reconnect()`, the host can have it connected to now (`agent.reconnect`); as `{ reconnect?, login?, logout?, trust? }`, a person can log in to it (`agent.login`) and approve what it runs (`agent.trust`) too |
| `spawn(options)` | another agent on the same kit (stores, runtime, kv, tool policies, `approve`), not started; `runtime` may be its own. A crew's workers are spawned agents |

`PluginParts`, every part optional: the capabilities above, and

| Part | Effect |
| --- | --- |
| `toolPolicies` | over every kit tool of the agent, in every run, after the host's |
| `turnPolicies` | turn policies, before the defaults |
| `owns` | capabilities the host takes from the runtime's context (`memory`, `schedule`) |
| `classify(item)` | a wake class for an inbox item, or undefined to pass to the next plugin and then the default |
| `posting(stream, input)` | before an entry the agent writes, by whatever tool: refuse it (`denied`) or give it another body. What others write does not pass here |
| `identify` / `route` | who wrote on a bridge, and a stream for a new chat, for what comes in through the agent's bridges; the first that answers wins, then the inbox's own |
| `knows(stream, chat)` | whether an outside chat reaches only people it knows (`writesTo`) |
| `agentPerMinute` | most turns a minute driven by other agents |
| `screen` | decides what `classify` marked `screen` (the run's `screen`); one per agent |
| `observe` | `{ inbox?, run?, tool? }`: they see, they do not steer; a throwing observer is ignored. `run(event, run)`: `run` is null for the main one's |
| `run`, `runOf` | what it gives each run; whose a stream it made is ("Several runs") |
| `start` / `close` | lifecycle |

`requires` names plugins that must be installed with it; a plugin offers an API through its own object (`crew().crew()`, `memory().space()`), not a registry.

Not plugins: bridges (Telegram, Feishu…). They are given to the agent (`createAgent({ bridges })`), which runs their inbound side; see "Bridges, contacts and other agents".

Ours, each its own entry point (`@rien7/agent/kit/<name>`), so a host pulls in only what it installs (`agent-memory` and `agent-judge` are optional peers):

- `memory({ store?, space?, index?, upkeep? })` gives notes as stable context, `memory_*` tools attributed to the turn, and notes readable by ref. Upkeep is decided by the memory's schedule (`upkeep: false` turns it off; a part of a space, from `narrowSpace`, has none):
  - **Hints** (on by default): when the agent goes idle and its notes have health findings, they are written into its own `memory:<agent>` stream by the `memory` system member, mentioning the agent, which wakes it. A hint is not repeated for a day unless a finding is new or the entry note grew. When it went out last is kept in the plugin's kv.
  - **Jobs** (`upkeep.job`): the host's `execute(stage, signal)` edits a staged copy, for example an LLM session with `stageTools(stage)`. The memory verifies it and commits all or nothing. Jobs run as idle work once a local day after `dailyAt` (minutes after midnight in `timeZone`; at most `maxFailures` failed runs a day), and when `memory().upkeep()` is called. Evidence is what the agent's streams said since the last job; `evidence(cursors)` replaces it. A job cut short by a restart is recorded as failed at start.
  - **More spaces** (`spaces`, a list or a function that gives it): the tools take one by name, the context lists them (`listSpaces: false`: not), and a session is told what others changed in notes it read there (`memory.md`, "More spaces"). `memory().read(space, key)` is for a tool of the host's own that gives such a note. Upkeep looks after the agent's own space alone; `space.findings()` says what another needs.
  - **Other runs** (`forRun(run)`) have the notes it gives them, `{ space?, spaces? }`, and none without it. `memory().read(space, key, { run })` is as that run has them ("Several runs").
- `contacts({ contacts? })` is who the agent knows, on which bridges, and how to reach them by name; `agentPeers({ … })` keeps its conversations with other agents in bounds (see "Bridges, contacts and other agents").
- `crew({ … })` adds the lead tools and the open-tasks block, and wakes the lead for reports. Each worker is an agent (`ctx.spawn`) in chat mode on its task, with only `task_report` plus its plugins, so it has what any agent has: `approve` for its runtime's requests, observers, background work, the kit's kv and tool policies. Workers do not start workers: `crew` among the worker or profile plugins fails assembly. `crew()` returns the `Crew` for a UI (tasks, `timeline`, `stop`, and `send` with `by` for what a person tells a worker; see "Watching a task" and "Someone else tells a worker something" in `run.md`). `activity(task, { actions? })` is what the worker did, from its trace: `{ plan, actions, notes, running, live }`, the runtime's own tools included; live while it runs, then as kept in the kit's store (none with contexts in memory). Live tool calls come through `agent.on` as the worker's (see "Activity"), and through `calls.onEvent`, with the worker's id as `turn.agent`. Plugins read a conversation's stored trace with `ctx.trace(conversation)` (`readTrace` in `@rien7/agent/context`). Options:

  | Option | What it changes |
  | --- | --- |
  | `profiles: { name: { description, runtime?, meta?, plugins?, tools?, mcp?, …, recall?, toolPolicies? } }` | Kinds of worker. The lead picks one with `task_start({ profile })`; their descriptions are listed in the tool's description. A profile can run on its own runtime, pass `meta` to it (`session: { model }` for oar) and bind its workers with policies (`onlyEffects` for a read-only kind). The chosen profile is kept in the task's record. As `{ description, of: (task) => … }` the rest is decided for each task, by the run that started it (`task.run`), say. |
  | `choose(input)` | the profile when the lead names none |
  | `worker: { plugins?, tools?, mcp?, …, recall?, toolPolicies?, approvals?, member? }` | what every worker gets; its member in the task. Or a function of the task |
  | `approvals: "owner" \| "deny"` (worker or profile) | `owner` (default): the worker's holds and runtime requests go to the kit's `approve`, with the task's origin as `where`, `<lead>/crew/<profile>` as `principal` and the task as `context`. People decide in the stream the task came from. The worker waits (its task is `waiting`, by `taskWaiting` / `taskResumed` in its stream), and the lead sees the ask there without being woken by it. `deny`: refused without asking. There is no "lead" mode: an agent's approval is no approval. |
  | `questions: "origin" \| "lead"` | `origin` (default): what a worker asks is asked of the people in the stream its task came from, in its own words, and their answer goes to it in theirs; the task is `waiting` meanwhile. The lead is not woken, and may answer first with `task_send`, naming the question (`answers`). Where nobody can be asked, the question wakes the lead. `lead`: always that. The lead's instructions and skill say which. See "A worker's question" in `run.md` |
  | `max` | workers at once (default 3); the rest queue |
  | `wakeOn` | what of a task wakes the lead (default `question`: one that is its to answer, `done`, `failed`, and `cancelled`: someone else stopped the task). A list of your own without `cancelled` leaves such a stop unread until the next turn. Off by default: `asked` and `answered` (a question people were asked), `instruction` (someone else told the worker something, `crew.send` with `by`) |
  | `prefix`, `text` | tool names; the reminder, resume, reopened, worker and quoted texts, and those of questions, answers and what others say (`CrewText`) |
  | `quote` | how much of what people said goes with a brief or an instruction as written (`run.md`, "People's words go as written") |
  | `run` | worker run options (`wake`, watchdog…); their `policies` come after the crew's report reminder (default transient retries; no answer reminder: a worker answers by reporting) |
- `reminders({ store?, stream?, clock? })` adds `remind`, `reminder_list` and `reminder_cancel`. A due reminder is written into the stream the turn was about, as a `system` clock, which wakes the agent. Reminders are kept in the plugin's `kv` by default (or a `ReminderStore`), so they survive restarts when the host's `kv` does; overdue ones fire at start. Used by mount point, `remind` takes one (or none), `reminder_list` lists all or one's, and the entry of a due one says which it is for: under its text (`text(reminder, mountName)` words it) and in its data (`mount`).
- `watches({ store?, stream?, clock?, look?, text?, wake?, retryMs? })` (`@rien7/agent/kit/watches`) is for looking at something again later, where a reminder says a fixed thing. The agent sets one with `watch` (at, about) and has `watch_list` and `watch_cancel` for its own; the host sets, moves (same `id`), cancels and lists its own with the plugin's `set`, `cancel` and `list` (`by: "host"`, `of`: the host's tag). When one is due, `look(watch, signal)` says what is the case now: its `text` is written under the watch's `about`, as the watch clock (`kind: "event"`, `data: { watch, by, at, of? }`), and woken as `wake` says (default `auto`, as something that happened; `screen` has the host's screen decide whether it is worth a turn, and without one it never wakes); its `again` keeps the watch, due then; `skip` writes nothing this time; null writes nothing and drops it; a `look` that throws is tried again after `retryMs`. Kept in the plugin's `kv` (or a `WatchStore`); one that came due while down is looked at on start. Of several runs, each lists and cancels its own, the main run all.
- `asks({ prefix? })` adds `ask_person` (see "Approvals through the inbox").
- `journal({ keep?, maxSteps?, flushMs? })` keeps the agent's recent turns (see "Journal"); read it through the value.
- `screen({ judge, instructions, when?, threshold?, perHour?, perDay?, … })` puts streams where nothing waits on the agent to a judge before they cost a turn (`judgeScreen`, "Screening" in `run.md`). `when(item)` picks which of them (default all). Its budget counts in the plugin's kv, so a restart does not reset it.

`postAs(inbox, stream, member, body)` writes as a system member, adding it to the stream first: how reminders and async tools wake the agent.

Always on, and configurable:

- inbox tools (`inboxTools: false | { prefix }`);
- recall over the agent's streams plus every plugin's resolvers (`recall: false`);
- the runtime trace (`trace: false`).

## Several runs

An agent has one run, its **main run**. With `runs` it has others beside it: each has a context conversation, a session, a wake and an inbox list of its own, for the streams that are its. They share the inbox, the plugins, the approvals and the workers. They open when something comes for them and close when idle.

The reason to have several is that what one conversation knows does not reach another. So **a run other than the main one has what it was given by name, and nothing else**. What the host forgot to say is missing, not open.

```ts
createAgent({
  id, inbox, runtime, plugins, …,          // the agent's, and the main run's
  runs: {
    of: (stream) => runIdOf(stream),       // null: the main run
    spec: (run) => ({                      // null: there is no such run
      plugins: ["notes", "search"],        // by name; "host": the agent's own capabilities
      allowTool: (t) => t.effect === "read",
      runtimeTools: ["Read"],              // default "none"
      asks: { where: stream },             // absent: what would be asked is refused
    }),
    idleMs, max,                           // kitDefaults.runs
  },
});
```

| `RunSpec` | |
| --- | --- |
| `plugins` | the agent's plugins it has. One installed later is not in it by itself. One that does not say `runs: true` cannot be named: the run is not opened |
| `allowTool({ name, plugin, effect })` | of those plugins' tools, the ones it has (default all). The kit's own (inbox, recall, skills) and the run's `tools` are not asked about |
| `instructions`, `tools`, `sources`, `skills`… | `Capabilities` of this run alone |
| `runtimeTools` | the runtime's own tools it has, in the runtime's names. Best effort, see below |
| `asks: { where, principal? }` | where people are asked what it asks, and whom an "always" belongs to (default `<agent>/run/<id>`) |
| `toolPolicies` | after the agent's, which are those of all its plugins, also the ones this run does not have |
| `runtime`, `meta`, `context` | default: the agent's |
| `chat` | one of its streams, that it is texted in |
| `conversation` | its context conversation (default `<the main one's>/run/<id>`) |

- **`of` is asked for every stream**, and is to give the same answer until `agent.runsChanged()`. One that throws or gives `undefined` leaves the stream to no run: nobody is woken by it, and an `error` event says so. It does not fall to the main run, which sees everything and would answer there. A `spec` that throws is tried again later; one that is null, when something new comes.
- **Streams of the kit's own** are not asked about: a task's is for the run that started it, a run's own stream for that run, the notes' hints for the main run. A plugin says so for its streams with `PluginParts.runOf`.
- **Mount points** are asked for with the run: `mounts.points(run)`, null for the main one. A run that may not have one is given a list without it.
- **There is one level.** A worker has no runs, and a run opens none.

**The inbox, as a run has it.** The agent is one member with one position in each stream, so each run is given a view. Tools, recall and plugins get the view, so none of them has to check.

| | The main run | Any other |
| --- | --- | --- |
| Woken by, told of, listed, marks done | its own streams | its own |
| Reads (recall and references too) | all the agent's | its own; another is `not_found` |
| Writes, by whatever tool | all | its own; another is `denied` |

- What the main run does in another's stream moves nothing there: what is unread for that run stays so.
- What a run other than the main one writes has `data.run`. What the agent said in a run's stream from another run is told to that run with its next turn there, or in the one that runs, since its session does not have it. It is left out where the inbox gives it in the same turn: amid what is unread, or with the last of what was read there, which a run gets at its first turn in a stream with something read, once each time it opens.
- The main run is not told of what happens in the others. It can read it.

**Opening and closing.** A run opens when something comes for it, when a call of it was allowed, when a task of it reports, at a start that finds a turn of it to finish, or by `agent.openRun(id)`. It is idle with no turn, nothing due, no background work and no call; its workers do not keep it open. After `idleMs` its session and process end. What it was is kept, and the next time the session is resumed.

- With `max` open, the one that was idle the longest is closed for a new one. When none is idle the new one waits (`waiting`), and what came for it stays unread. The main run is not counted and never waits.
- One that cannot be opened is `failed`, and tried again later each time. The others go on.
- `agent.runsChanged()` takes what `of` and `spec` say now. A tool taken from a run is refused at once. The run begins no turn from then on, and what it has under way ends as it would: its turn, its calls, a held call that is being run, idle work and the runtime's background work. Then it closes and opens anew, with what was due and what came in meanwhile. Work beside turns is waited for at most `kitDefaults.runs.workMs` once something waits for the run, or when there is no such run any more; the runtime's is then lost, and the agent told so. `openRun` and `call` wait for the run that opens anew, and reject at once when there is none. Functions in a spec are the same only when they are the same object: a `spec` that makes new ones each time has every open run opened anew by each `runsChanged()`.
- `agent.forgetRun(id)` closes one and deletes what is kept of it (`stores.md`). Its streams and notes are the host's to delete. What it had asked people is closed, and an answer runs nothing (`Approve.withdraw`; with an approve that has none, the ask stays open, and says so once it is answered).
- **Where its record is:** in `store`, else in the storage `kv` gives for `<agent>/runs`. `runStore` is the main run's alone, so an agent with `runs` and a `runStore` or `contextStore` but neither of those does not start: a turn under way would be lost with the process.
- The ceilings of `wake` (`agentPerMinute`, `autoPerHour`) count over all runs.

**What it costs.** Each open run is a session, and with most runtimes a process. Measured on one Linux machine with a stand-in for the model that answers at once, from the send to the first request the runtime made, and 3 to 5 times each:

| | First open | Resume | Session that was open | Memory while open |
| --- | --- | --- | --- | --- |
| Claude Code 2.1.296 | 0.5–0.6 s | 0.5–0.6 s | about 25 ms | about 215 MB |
| codex-cli 0.162.1 | 0.3–0.5 s | 0.3 s | about 60 ms | about 216 MB |

Tokens are not in it. A resume sends the conversation again, and what the provider still has cached of it goes by the provider.

**A close can take 10 s in a host that runs on Bun.** There (Bun 1.4.3, oar 0.159.1) the runtime's process was still alive when oar's grace period ended, and was then killed; on Node the same close of Claude Code took 0.1 s. Why is not established. It matters where a run waits for room, or something comes for a run that is closing: both wait for it. `OAR_KILL_GRACE_MS` in the host's environment sets the period; with 1000 a close took 1 s, and the sessions resumed with their history.

**The runtime's own tools** are outside the call path: a shell or a file tool reads what the process can read, and no view or policy sees it. `runtimeTools` has the runtime leave out all but those named, at every open and resume, where its adapter can (`carries.tools`).

- **Best effort.** Where it cannot, the run opens with all of them, and shows it: `runtimeTools: "unlimited"` in `activity().runs` and in its `open` event. A host for which that matters gives such a run another `runtime`.
- `@rien7/agent/oar` can for Claude Code (`--tools=…` in `launchArgs`; one of the host's own goes first). It then leaves out the user's own configuration too (`userConfiguration: "exclude"`, unless set): their instruction files, memory and MCP servers. Files of the project are still read, so give such a run a `cwd` of its own. For other runtimes it cannot. Codex has no list of what is allowed, and with all its switches off some tools were left. pi has no tools of its own.
- **It is not a sandbox.** With `["Read"]` a run reads every file the process can.

**Approvals.** What a run asks goes to `asks.where`; without `asks` it is refused, as the people in its own streams are those who should not decide it. This holds for held calls, the runtime's requests and questions, forms, and its workers' approvals.

- An "always" is kept for `asks.principal`, so one given for the main run does not hold for another, nor the other way round.
- An allowed call with `apply` runs in the run that made it, which is opened for it, with what that run may have by then. A run there is no more has it not run, and the ask says so.
- The answer wakes the run that asked, and not the one whose stream it was asked in. What it is told goes into its **own stream**, `run:<agent>/<id>`: the agent and system members, no outside chat. The text names the stream the call was about.
- "Deny and stop" stops that run's turn.

**Plugins.** `setup` runs once, as ever. A plugin whose tools go by the scope they are given only needs `runs: true`. One that keeps something for a conversation (what a session was told, a list of what is open) makes it in `run`:

```ts
interface AgentPlugin { …; runs?: true }
interface PluginParts { …; run?(run: PluginRun): RunParts | null | Promise<RunParts | null>; runOf?(stream: Stream): string | null | undefined }
interface PluginRun { id: string | null; conversation; inbox; turn(); kv(name?); poke(); background; signal }
type RunParts = Capabilities & { turnPolicies?, toolPolicies?, close? };
```

- `run` is called for the main run too (`id: null`), also in an agent without `runs`. What it gives is beside the plugin's other parts; null: nothing.
- **The mark is needed because the mistake is silent.** A source that keeps state in `setup` works with one conversation and leaks with two.
- **A plugin's `toolPolicies` are over every run**, whether or not `spec.plugins` names it. They are limits of the agent, so leaving a plugin out of a run takes its tools away and loosens nothing. The same goes for the host's. A policy that is only for the runs that have the plugin is given by `run`, and one that differs by run looks at `scope.run`.
- `ctx.turn()`, `ctx.conversation` and `ctx.poke()` are the main run's. `ctx.turns()` gives the turns of all, and `ctx.runOf(stream)` whose a stream is. `ctx.inbox` is the whole inbox: what acts for a turn takes the one of `run`. A policy that reads the trace passes `scope.conversation` to `ctx.trace`.
- `observe.run(event, run)` is given the run; for `observe.tool` it is in the scope.

| The kit's own | In another run |
| --- | --- |
| `crew` | lists and steers the tasks it started, the main run all (`run.md`, "Tasks of a run"). `worker`, and a profile's `of`, may be functions of the task, so a worker gets what fits the run that sent it |
| `reminders` | lists and cancels its own, the main run all. A due one goes where it was set, which wakes the right run |
| `watches` | the same, for the agent's own; the host's are the host's |
| `memory` | has what `forRun(run)` gives: `{ space?, spaces? }`, or null for no notes (the default). A part of a space is `narrowSpace` (`memory.md`). Upkeep is the main run's, on what was said in its streams |
| `contacts` | sends only into its own streams. `contact_list` shows every contact: leave it out with `allowTool` |
| `agentPeers`, `asks`, `journal`, `screen` | go by the stream and the turn |
| MCP servers | one connection for all, so one login and one state. A server with a state ("the current page") belongs in one run only |

**Turning it on for an agent that has a history.** A run begins with what is unread in its streams, and its first session gets their recent entries. The main run's session still holds what was said there before: a host that minds has it start a new one. An interrupted turn for a stream that is another run's now is not sent again; what it was given is unread again and wakes that run. Turned off, all streams are the main run's, and what is kept of the others stays until deleted.

**Not covered:** the runs are one member, so the main run can write into a stream while another run answers there, and a post on its way is not held for it. Two processes that both open one run answer twice, as two that start one agent do.

## Bridges, contacts and other agents

Three pieces, each with one question (`bridges.md`, "Boundaries"):

```ts
createAgent({
  bridges: [bridge],
  plugins: [
    contacts({ contacts: [{ name, description, kind: "person" | "agent", identities: [{ bridge, id }], reach?: { bridge, target?, peer? } }] }),
    agentPeers({ notice?, limit?, levels?, agentPerMinute?, note?, readIsEnough?, status? }),
  ],
})
```

**Bridges** (`createAgent({ bridges, bridging?, writesTo? })`): how it is connected.

- While the agent runs, each bridge with `connect` is kept connected (`runBridges` of `@rien7/agent/inbox/bridges`), with its place in the kit's store under `kv/<agent>/bridge/<id>/`. `bridging` is `{ reconnectMs?, closeMs?, onError? }`.
- `agent.links()` says how each of them stands: `connecting`, `connected`, `down` (since when, why, and when it is tried again), or `idle` without an account (`inbox.md`, `runBridges`). Each change is a `bridge` event of `agent.on`: `{ kind: "bridge", link }`. `agent.retryBridge(id)` tries one that is `down` again at once.
- `agent.sync({ limit? })` sends what is due through them, and tells the other sides what the agent read (`Bridge.read`). When is the host's choice: after a turn, or on a timer.
- **Typing.** While a turn about a bound stream runs, the kit has its bridges show that a reply is being written (`Bridge.typing`), again before each showing goes away (at 0.8 of `Bridge.typingMs`; 5 s for a bridge that does not say). It is a courtesy: nothing waits for it, and one that fails changes nothing. It is not shown where `writesTo` does not let the agent write, nor while the turn waits for a person's answer (nothing is being written then; a request from between turns does not count). It ends when the turn ends or is being stopped. A `writesTo` of the host's own is therefore also asked once per turn, for the stream's bindings.
- What comes in is asked of the plugins' `identify` and `route` first, then of the inbox's own. Its bridges are its own: what names their account (`mentionsSelf`) mentions the agent. A stranger's new chat therefore goes to the host's `route`, and is passed over without one.
- **`writesTo`: whom the agent may write to in outside chats.**
  - `"contacts"` (the default with `bridges` or `contacts`): only where every chat an entry goes to is known to a plugin (`knows`). Anything else is refused (`denied`), whatever tool wrote it. Streams bound to nothing are not concerned. An agent with `bridges` and no `contacts` therefore writes to nobody outside: it hears what comes in, and its posts there are refused until the host sets `writesTo` or installs `contacts`.
  - `"anyone"`: no rule.
  - `({ stream, to, known }) => boolean`: the host's own.
  - It is a rule for the agent and its plugins, whose tools cannot name chats. A plugin that names them on `ctx.inbox` (`append({ deliver })`) is held to it too. The host's code is trusted and is not: what it appends to its own inbox (`agent.inbox`), and where `createInbox({ deliver })` sends an entry, are its word.

**`contacts({ contacts?, prefix?, kind?, starts? })`** (`/contacts`): who someone is and how to reach them.

- **A contact is one member**, whose id is the contact's `name`. `identities` are what they are called on each bridge; whichever they write from, they are that member, with the contact's `kind` and name whatever the platform says. The owner is a contact like any other; `identities: []` is for someone met only in the record. When the inbox already has a member for them, give the contact that id as its name.
- **A stranger** is an identity no contact lists. It stays what the platform calls it. If that is a contact's name or the agent's own id, the bridge's id goes before it (`<bridge>:<id>`), so nobody passes for a member. Levels of trust are the host's policies, by member.
- In the chat of a contact that is an agent, a stranger the bridge calls a person is taken for an agent: the other side cannot restart its own budget.
- **Chats.** A chat given in `reach.target` has its stream from the start. One a contact begins gets a stream (`contact:<bridge>:<chat>`), titled with the chat's name there (`chatName`) or else theirs; `starts(input)` false leaves such a message to the inbox's own `route`. A chat is a contact's when it was given or opened with them, or when everyone in its stream is a contact; so a chat they began is not written to once a stranger is in it.
- **By name.** `contact_list` lists them. `contact_send({ contact, text, new?, title? })` writes in the latest conversation with one, or opens one (`reach.peer`, for a bridge with `open`). An answer is a message in that conversation; from there the inbox tools work as anywhere.
- More contacts are kept in the agent's storage with `save` and `remove` on the plugin's value; those given in code cannot be changed there. The agent has no tool to change its contacts. `of(stream)` says whose conversation it is.
- A host that runs its bridges itself passes the value's `identify` and `route` on.

**`agentPeers({ … })`** (`/agent-peers`): what keeps conversations with other agents in bounds. An agent with `bridges` has it by default. Your own among `plugins`, with other options, takes its place; `createAgent({ agentPeers: false })` leaves it out, and then nothing but the run's loop guard stops two agents from answering each other. `agent.peers` is the one installed, or null. It looks at streams with an outside chat where another member is an agent, so it needs no contacts.

- **Budget.** The agent's turns for a peer's streams are counted per member since a person last showed attention in one of them: wrote there, or read on (`seen` moved). At `notice` (30) an event by the `agent-peers` system member says so in the stream. At `limit` (60) the peer's streams are parked: they wake no turn, and are not told during one, until a person shows attention; an event says that too. `levels: { <member>: { notice?, limit? } }` sets others for some. A follow-up turn counts, a resend does not.
- **Letting a parked conversation go on is the host's to arrange.** Nobody is added to look on, so a conversation between agents stays parked until this happens:
  1. At the limit, the plugin writes an event into the stream: `data: { budget: "parked", peer, turns, limit }`. The host hears it (`inbox.on`, `appended`) and pushes it to the owner. The other side is not sent it, as no event is by default.
  2. The owner looks, and says to go on.
  3. The host calls `agent.peers.attention(peer)`. Or it makes the owner a member of the stream (`saveStream`), and their reading (`inbox.seen`) or writing there is attention; being let in is not yet.
  4. The count starts again from 0, and what waited wakes the agent.

  ```ts
  inbox.on(async (e) => {
    if (e.kind !== "appended" || e.entry.kind !== "event") return
    const { budget, peer } = e.entry.body.data ?? {}
    if (budget === "parked" && (await askOwner(e.entry.body.text))) await agent.peers?.attention(String(peer))
  })
  ```
- **Attention** counts from people who are members of the stream. It is heard live, and looked for in the record at start, after each turn, and every `checkMs` while something is parked (what other processes did).
- Without `contacts`, a person is whoever the bridge says is one. An agent on the other side that names people of its own can restart its budget; the host's `identify` can prevent that.
- **Rate.** At most `agentPerMinute` (30) turns a minute driven by agents. The host's own `wake.agentPerMinute` goes first.
- **The note.** The first message the agent opens a conversation with starts with `inboxDefaults.agents.note` (`note` replaces it, `null` leaves it out). It is part of that message in the record too.
- **Read and not answered**, a peer's message still waits: it is listed until the agent posts there or marks it done, but wakes nobody and gets no reminder. With `readIsEnough` (off), it is done (reason `no_reply`) at the end of the turn that read it, unless a person waits there too.
- **Status** (`status`, off): while a peer works on a reply or is gone, the agent's context says so, where it is the only one on the other side.
- `usage(member)` gives the count for a UI.

## Instructions and skills

Text reaches the model in layers, each when it is needed:

| Layer | What | When |
| --- | --- | --- |
| `instructions` | how things work: the host's, then each plugin's (one stable block each, first in the opening) | every session |
| skills | a way of doing something, read when the agent does it | its name and description always; its text on demand |
| tool descriptions | what each action does | every turn (or found through the catalog) |
| the turn's text | what happened | each turn |

Instructions describe mechanisms; the longer how-to is a skill. `instructions` is a string or a function (read at each opening, so a host's edit shows as drift).

**Skills** are the common `SKILL.md` layout (frontmatter `name`, `description`; a markdown body; files beside it). A skill grants nothing: what the agent may do is still its tools and their policies. Where one is kept does not matter (`SkillSource { list, read }`):

- written in place: `skills: [{ name, description, body, frontmatter?, files? }]`, or `inlineSkills([...])`;
- `kvSkills(kv)`: in any key-value store, the kit's included (SQLite, Postgres), editable by the host (`SkillStore { put(skill, { base }), remove }`; `base` is the hash it was edited from, and a skill changed since fails `SkillConflict`);
- `dirSkills(dir)` (`/skills-fs`): a directory of skill folders, read again on each `list`.

The other frontmatter keys are kept as written (`frontmatter`), and say on what terms the skill is used (`plugins.md`, decision 13): `disable-model-invocation` and `user-invocable` (who may), `argument-hint` and `arguments`, `paths` (files it is about), `allowed-tools` (what it is held to; it grants none).

**A person asks for a skill** when the host puts `data.skill: { name, args? }` on their entry, however they typed it. The turn that is given the entry gets the skill's text with it, arguments in place. Only a person's entry counts. `agent.skills()` lists what there is to offer: each skill with `invocation` (`model`, `user` or `both`), `argumentHint`, `arguments`, and its `source` (`host`, or the plugin's name).

```ts
await inbox.append(chat, { author: person, body: { text: "/release v2", data: { skill: { name: "release", args: "v2" } } } });
```

The host's, the profiles' and the plugins' skills are combined; two with one name fail assembly. `skillStoreContract` (`/testkit`) is the store contract. The agent has no tool to write skills: what people teach it goes into its notes.

How they reach the runtime is the adapter's:

- **The runtime finds them itself** (`carries.skills`): the adapter gets them in `wants.skills`. `oarAdapter({ skills: { root } })` writes them under `<cwd>/<root>` (where that runtime looks, which the host knows) before each session opens and each turn starts, when they changed. A manifest (`.agent-skills.json`) records what it wrote; it changes and removes only that, and leaves another folder of the same name alone (reported through `onWrite`). The frontmatter goes along as written, but for `allowed-tools` and `hooks`, by which a runtime would allow or run something. Conversations sharing a cwd share the folder.
- **Otherwise**, the kit puts a catalog in the opening (one line per skill the model may use, within 4% of the window and 16,000 characters) and adds `skill_read({ name, file? })`. One with `paths` is listed once the agent worked on a file they match. An edited skill changes the catalog, which the context engine handles as drift.

`crew` gives the lead its instructions and the `crew-delegation` skill; `memory` gives `memory-notes`. Each takes `instructions` and `skill` (`false` for none, or a replacement).

## External plugins

Plugins come from two places: code (`AgentPlugin`, the kit's own `crew`, `memory`…) and directories. `@rien7/agent/kit/external` loads a directory in the common layout (Agent Plugins, and Claude's and Codex's). The design, the states and the policy are in `plugins.md`.

```
plugin.json              (or .claude-plugin/plugin.json, .codex-plugin/plugin.json): { name, description?, version? }
skills/<name>/SKILL.md   and the files beside it
mcp.json                 (or .mcp.json) { "mcpServers": { <server>: { type?, command, args?, env?, cwd? } | { type?, url, headers?, auth?: false, oauth?: { clientId?, clientSecret?, scopes? } } } }
INSTRUCTIONS.md
```

- `loadPlugin(dir, { env?, dataDir?, trust?, policy?, effects?, timeoutMs?, onSkip? })` gives an `AgentPlugin` named by the manifest, with `parts`: what is known before setup. Only a manifest that cannot be read, or a name that is not valid, fails it (`PluginLoadError`). Any other wrong part is left out and listed: a server whose spec is malformed or needs a value it does not have (`needs_setup`, with `missing`), a path outside the plugin, what the kit does not run (`unsupported`: hooks, commands, agents…). `loadPlugins(dir)` loads every folder with a manifest under `dir`; one that cannot be loaded is a plugin of the folder's name that gives nothing and lists its `manifest` as `failed`.
- The manifest can point elsewhere: `skills` (a path or paths), `mcpServers` (a path or the servers themselves), `instructions` (a path). These paths stay inside the plugin, links followed.
- Skills are named `<plugin>-<name>`, tools `<plugin>-<tool>`; with more than one server, `<plugin>-<server>-<tool>` (a dot in the plugin's name is a hyphen there). The skills and instructions are read when used, so an edit shows (a skill folder is read again only when its files changed).
- In server specs `${PLUGIN_ROOT}` (and `${CLAUDE_PLUGIN_ROOT}`) is the plugin's directory, `${PLUGIN_DATA}` the host's `dataDir`. `${VAR}` and `${VAR:-default}` come from `env` (default the process's). Transports: stdio, and streamable HTTP (`type` absent, `http` or `streamable-http`). A stdio server runs in the plugin's directory, or its `cwd` inside it or the data directory.
- **The kit serves a plugin's MCP tools itself.** It connects to a server as a client and turns each tool into a kit tool, so policies, approvals, receipts and the journal apply to them. A server whose tool list it kept from an earlier run (`cache`; default the plugin's own storage) connects at its first call; the others connect at assembly, all at once, and one that cannot is `failed` while the others serve. A tool's effect comes from the server's annotations: `readOnlyHint` → read, `destructiveHint` → destructive, anything else → write; the policy's `effects` override them. `idempotentHint` is kept, and a tool is `external` unless the server says `openWorldHint: false`. The server checks the input; the kit only checks that it is an object. A server's error result reaches the model as `internal` / `fix_input`; a call that got no result is `unavailable` or `timeout`, with `details.delivery`: `not_sent`, `may_have_run` or `server_error` (`plugins.md`, decision 9). A result with structured content and no text reads as that content's JSON. An embedded resource reads as its text; a binary one, a resource link and audio are one line each that says what is there, never the bytes. Each agent connects on its own, and the tools are listed once, at connection.
- **Connections.** A server is closed after `idleMs` with no call in flight or waiting for a person, and started again by the next call. After a connect failed, calls fail at once for `failFastMs`; `agent.reconnect({ plugin, id: "server:<name>" })` tries now. When a server says its tools changed, the agent's follow. `cache`, `idleMs` and `failFastMs` are options of `loadPlugin(s)`, `mcpPlugin` and `connectMcp`; give several agents (a crew's workers) one `cache`, or each learns every server by itself. With one `pool: mcpPool({ idleMs?, failFastMs? })` they also share the connections to servers started the same way, where they have the same `credentials`.
- **Logins** (OAuth, servers over HTTP). Give `credentials`, a `CredentialStore` of your own: `{ get(url), put(url, credentials), delete(url) }`. It is the only place tokens are written, and one login serves every agent with that store object. A server that wants a login is `needs_login`, and calls to it fail with `details.reason: "needs_login"`. When a person asks for it, call `agent.login({ plugin, id: "server:<name>" })` and open its `url`; give the address the browser is sent back to, or what the person pastes, to `agent.completeLogin(state, callback)`. Both reject with a `LoginError` (`reason`). `agent.logout` deletes the login and does not revoke it at its provider. An attempt lives in the process that began it.
  - The host's own requests to such a server (its other endpoints, beside MCP): `agent.serverFetch({ plugin, id: "server:<name>" })` is a `fetch` bound to it, with its configured headers (over the host's) and its login, refreshed as a connection's is. A path is of the server's URL; another origin is refused before anything is sent, and redirects are not followed. A request a refresh sends again is sent with its body again: give one that can be (not a stream). The token is not the host's to see. A request rejects with a `ServerFetchError` (`reason`: `not_found`, `elsewhere`, `needs_login` (begin a login), `unsettled` (try again), `host_only`); otherwise the server's answer is the answer, a 401 of a server that has no login too. A part that has it is `fetchable`. No tool or plugin has it.
  - `login: { redirectUrl?, clientName?, client?, loginMs? }`: where the browser is sent back to (default `kitDefaults.mcp.redirectUrl`, where nothing need listen: the person copies the address), what to register as, and a client registered beforehand (`client(server)` gives `{ clientId?, clientSecret?, scopes? }`). A server's spec may bring one as `oauth`; the host's goes before it.
  - `auth: false` in a spec or the policy: no login; a 401 is a failure. A server with an `Authorization` header has none either.
  - The kit merges refreshes within a process. Two processes on one store may both refresh; the one that comes second takes what the first stored. Some authorization servers end the whole login when a spent refresh token comes again; there, let one process use it.
  - `credentialsContract` (`/testkit`) is what every store passes; `memoryCredentials()` is for tests.
- **Forms, resources and prompts.** A form a server asks for during a call goes to `approve` (`kind: "question"`, with `form`), for `formWaitMs`; without an `approve` it is declined. Its resources are read with `context_resolve` (`mcp:<plugin>/<server>` lists them). Its prompts are in `agent.skills()`, for people to ask for (`data.skill`). `plugins.md` has the rules (decisions 14 to 16).
- **Approval of what a plugin runs.** Give `trust`, a `TrustStore` of your own (`{ get(hash), put(hash, { by, at }), revoke(hash) }`), to `loadPlugin(s)` or `mcpPlugin`, and a stdio server starts only once a person approved it. Do so when the directories are not yours. Until then its part is `needs_approval` and it has no tools. Show the person `await agent.trustSubject({ plugin, id: "server:<name>" })` (command, arguments, directory, environment names, the plugin's files by hash), then call `agent.trust({ plugin, id }, { hash, by })` with the hash they saw. It is read again at every start, so an edit needs approving again. `agent.untrust` revokes it and stops the server. They reject with a `TrustError` (`reason`; `changed`: look again). What it covers and does not is in `plugins.md`, decision 11. `trustContract` (`/testkit`) is what every store passes; `memoryTrust()` is for tests.
- Each server's tools are a set of their own: carried by every session, or found through the catalog (`discover`) as the policy says, else when the server has more than `kitDefaults.mcp.discoverAbove`. The server's own instructions join the plugin's in the opening when it carries the tools; those of a `discover` server are given when its domain is opened, and the list has a sentence.
- **The host's `policy`** says which servers, tools and skills the agent has, what calls do, when a person is asked (`ask`), the exposure and the timeouts, in layers that combine to the strictest (`PluginPolicy`, `plugins.md`). It is a function of the plugin's name, or the layers themselves.
- A server that goes away is connected to again at the next call; the call that failed is not repeated, since it may have run. Its part is `disconnected` meanwhile. `onStderr` receives a stdio server's stderr; without it, stderr is dropped.
- `mcpPlugin(name, servers, { policy?, … })` does the same for servers given in code (tools named `<server>-<tool>`). `connectMcp(spec, { prefix?, effects?, effectOf?, only?, has?, cwd?, cache?, pool?, idleMs?, failFastMs?, credentials?, approve?, formWaitMs?, onEvent? })` is the connection under both; its `tools` are the server's now. `onEvent` gets the connection's facts (`McpEvent`): `connected` (its tools, how long it took), `closed`, `idle`, `reconnected`, `reconnect_failed`, `tools_changed`, `needs_auth`, `logged_in`, `logged_out`, `needs_approval`, `approved`, `revoked`, `resources_changed` and `prompts_changed` (how many), `form_asked` and `form_answered` (which fields, what came of it), and `stderr` (how much). Both plugins record them as telemetry and as their parts' states.
- This needs `@modelcontextprotocol/sdk` (an optional peer). To hand a server to the runtime instead, outside the call path, use `mcp`: an escape hatch, for what the kit cannot serve.

**Every plugin's parts.** `agent.plugins()` lists the installed plugins, each with `about` (`description`, `version`, `dir`) and its parts as they stand now; each change comes through `agent.on` as `{ kind: "plugin", plugin, id, part }` (`part: null` once it is gone). A code plugin that says nothing is listed with no parts.

## Persistence

What must outlive the process is the inbox (its own SQLite or Postgres store) and one key-value table beside it: `createAgent({ store })` with `sqliteKv({ db })` or `pgKv({ client })` (`memoryKv()` by default). The kit splits it by key prefix (`prefixKv`). Every key, who writes it and what a restart does to work under way is in `stores.md`:

| Prefix | What | Lost, it would mean |
| --- | --- | --- |
| `run/<agent>` | the turn in flight, the one due next, the wake counts, background work that ran or is owed a turn | a message already marked read never answered |
| `ctx/<conversation>/` | the context: sessions, compaction, blocks sent once, turn records | the summaries and hand-over gone; the context rebuilt from scratch |
| `runs/<agent>/<run>`, `kv/<agent>/runs/<run>/…` | the same of its other runs | the same, for that run |
| `kv/<agent>/<plugin>/…` | plugins' storage: reminders, jobs, contacts and their budgets | reminders never fire; an agent waits for a job forever |
| `kv/<agent>/receipts/turn` | what the turn wrote | a turn sent again does its writes twice |
| `kv/<agent>/bridge/<id>/…` | a bridge's own place in its outside platform | it reads back further than needed (each message is still taken once), or misses what came while down |

Pass `inboxApprove` a part of it too (`prefixKv(store, "approvals/")`) for lasting grants and for the calls to run on their answer. It reads replies through an inbox consumer (`approvals/<member>`, decision 12 in `inbox.md`), so an answer given while no process ran is acted on at the next start, before the asks still open are closed. Hosts that run several processes on one record create the inbox with `pollMs`, so runs and crews hear entries the other processes wrote. Spawned agents (workers) share the store under their own ids.

Not kept, since it ends with the process: a runtime's wait for an approval, timers, inbox listeners. A restart recovers from the record: the run resends an interrupted turn (`recover`), the context resumes its session where the runtime still has it and otherwise sends its blocks again to a new one, jobs left running are written as interrupted, and `inboxApprove` closes the runtime asks an earlier process left open (`ready`).

**What is kept, and how it changes.** Each thing that is one of several has a key of its own, so writers of different ones never meet, and what several change is changed with `update`:

| Keys | |
| --- | --- |
| `reminders/<id>`, `watches/<id>`, `book/<name>` (contacts), `skill/<name>`, `apply\|<agent>\|…` (calls to run on their answer) | one key each, found with `list`. A skill's `base` is checked as it is written |
| `opened/<name>` (contacts), `calls` (the screen's budget), `running` (jobs), `turn` (receipts), `state/<peer>` (`agentPeers`) | changed with `update`. A peer's turns count in every process, and a person's attention in one starts the count again in all |

- **Bounds.** Of the chats opened with a contact the newest are kept (kitDefaults.contacts.opened), and none once the contact is removed. A peer's place is kept in the streams it is still in, the last written in first (kitDefaults.agentPeers.marks). An older chat is still the contact's by its stream; attention shown in an older stream while the agent was down is not looked for.
- **What an earlier version left** is read where it was: the arrays of reminders and contacts go as their items do, held calls and the list of those to run are gone through as before, and a skills `index` is dropped with the next change. A held call's row that nothing will come back to (its ask closed or gone, its answer older than `onceMs`, a `null`) is deleted at the approver's start, and now and then while it runs.
- **Not carried over:** a lasting grant kept as `true` (before 0.8.2) to a principal, or for a tool, with `%` or `|` in its name. The old key could stand for someone else's as well, so a person is asked again. The same goes for what was kept under a contact's or a peer's name with a `%` and no separator: its opened chats and its count start again.
- **Read with a look.** What comes back is checked for its least shape, and a part that is none is left out. Dictionaries by an id have no prototype, so no id is special.

One SQLite connection can hold the inbox and the kv: `sqliteKv` waits for the connection's queue, so a write is never part of an inbox transaction that rolls back (see the SQLite connection note in `memory.md`).

A store is a `KeyValue`, four methods over JSON values:

| Method | |
| --- | --- |
| `get(key)` | a copy of the value; `undefined`: no such key |
| `put(key, value)` | `undefined` deletes the key; `null` is a value like any other |
| `update(key, fn)` | what the value is becomes what `fn` makes of it, atomically against every other write of the key, other processes' too. `fn` is synchronous, does nothing else, and may be called again. A throw changes nothing. Returns what is stored now |
| `list(prefix)` | every key that starts with `prefix`, with its value, in no promised order. No character is special |

- **All four are needed.** A store without `update` or `list` is refused where it is given (`checkKv`: `createAgent`, `prefixKv`…). There is no fallback to a `get` and a `put`: that loses writes, between processes unseen, and a store that cannot be atomic should be known at the start. A host's own store gets `update` from what it stands on: a transaction, a compare-and-set, a version column.
- **`sqliteKv`** updates in a transaction of its own (`BEGIN IMMEDIATE`), begun and ended in one turn of the connection's queue. It sets `busy_timeout` on the connection (kitDefaults.kv.busyTimeoutMs), as the inbox and the index do.
  Two options, both off by default:
  - **`reader`:** a second connection to the same file, which can be read-only, for `get` and `list`. They then do not wait for what is queued on `db`, such as a long inbox transaction. Writes and `update` stay on `db`, in turn. It needs WAL mode and the same file, and is refused otherwise. Reads through it see what is committed: a write that was not awaited may not be there yet, and inside an inbox transaction they see the state before it (without a `reader`, such a read is refused as `nested`).
  - **`erase`:** see "What deleting leaves" below.
- **`pgKv`** writes over the row version it read (`xmin`) and reads again when another writer was first. It has an index on `key COLLATE "C"` for `list`, made at creation on a table that lacks it. The table itself is as it was.
- **Secrets are not in it.** `createAgent({ secrets })` is the host's storage for them, two methods (`SecretStore`: `get(key)`, `set(key, value)`, where `undefined` deletes): the system's keychain, a secrets service. What bridges need again after a restart goes there, under `<agent>/bridge/<id>/`. Without it such things are in memory only, and what that costs is the bridge's to say (`messengers.md`).
  - **`sealedSecrets({ kv, keys })`** makes one over any store, for a host that has a key and no such place: AES-GCM, with the key from the host. `kv` is best a prefix of its own (`prefixKv(store, "secrets/")`). A value is bound to its name. One that does not open, or is not sealed, is an error. The first of `keys` seals and all of them open, so a key is replaced by putting the new one in front. The package has no key and makes none: where the host keeps it is what the sealing is worth.
- **`kvContract(test, make, { again? })`** (`/testkit`) is what every store passes. With `again`, a second store over the same table, it checks between the two as well.

**What deleting leaves.** A deleted row is gone for every reader, but a database keeps its bytes for a while: SQLite on the page and in the WAL, Postgres in the dead row until a vacuum, and in its WAL. Held calls (their input), receipts and a bridge's place are such rows. The host opens the database, so none of this is changed unless it asks:
- **`sqliteKv({ db, erase: true })`**, or `erase: (key) => boolean` for some keys only. It turns on `PRAGMA secure_delete` for the connection, so for the inbox's tables on it too. After such a key is deleted it empties the WAL (`wal_checkpoint(TRUNCATE)`), and once at the start, for what an earlier process left. The delete resolves after that. While another connection reads, the WAL cannot be emptied: the delete resolves all the same, and it is tried again every `kitDefaults.kv.eraseRetryMs` until it is.
- **`sqlSecureDelete(db)`** and **`sqlTruncateWal(db)`** (`@rien7/agent/index`) are the same two steps for a host that decides itself when, such as at an idle point. `sqlTruncateWal` says `false` when a reader was in the way.
- **What it does not reach:** rows deleted before it was on (run `VACUUM` once), a value written over, which stays in the WAL until that is next emptied, deletes through a connection of another process that has not turned it on, backups, replicas and file system snapshots. On Postgres it is the host's: vacuum settings and how long WAL and backups are kept.

**Names in keys.** A key joins its parts with `/` or `|`, and some parts are anyone's to choose. So each name goes in as a segment (`keySegment`), with `%`, `/` and `|` escaped, and two lists of names never make one key. A plugin does the same with names of its own; the `name` it gives to `ctx.kv(name)` is a path of its making, left as it is. With the `kv` option the host gets the namespace with its names already escaped.

- A name without those three characters is its own segment, so keys written before names were escaped are the same as now.
- An agent, a plugin, a bridge or a conversation with one of them in its name had its keys under another prefix. When the store still has some there, the agent does not start, and says what to move: `moveKeys(store, from, to)`, once, while nothing else uses them. It is not done by itself, because the old prefix may be another agent's as well. With the `kv` option, moving is the host's to check.

## Journal

The `journal()` plugin keeps the newest 50 turns (`keep`) in its kv. Each `TurnJournal` records why the turn ran (`reason`, `focus`, `parent`, a follow-up's `note`), its steps (tool calls with outcome, masked summary, time and `cut` when the result was longer than the model read; notices; approvals; stalls; recoveries), how it ended (`outcome`, `failure`, `why`, `next`, and `errorShape` when it went wrong: the same for each turn that failed that way), `ms`, `firstOutputMs` (how long the model's first output took) and `usage`, with `usage.cost` in US dollars where the runtime prices it. It also names the entries of the record around the turn: `read`, the spans it was given (with its text and steered in, less a steer the model never got), and `posted`, each message the agent wrote while it ran, once it ended. So a host goes from a message to the turn that handled it, and from there to what came of it. A resend adds to the same record. `list({ limit? })` returns the newest first, and `get(turn)` returns one record. `screens({ limit? })` gives the screenings between turns, newest first (see "Screening" in `run.md`). It holds no model text, which is the runtime's own record, and nothing token-shaped: that is taken out in one place, as a record is stored or read. `judgeScreen({ judge, instructions, store?, … })` (`/screen`) is the screen without the plugin, for `run: { screen }`.

- **When it is stored.** A record is stored as its turn begins and as it ends. The steps between are stored together, at most `flushMs` (default 1 s) after the first unsaved one, and more steps do not put that off. `flushMs: 0` stores each at once. Reading through the plugin's value always has them all.
- **What a crash can lose:** the last `flushMs` of steps of the turn that was running. Its start is stored, so the turn is listed, without an `endedAt` and as `abandoned`, which tells it from the one that runs. A turn the run sends again after the restart is under way again, in a new record under its id. Closing the agent stores what is left.
- **`index`** is one key with the order of the turns, which their own keys do not say, and it is what `keep` counts. It is written once per turn, at its start (at its end only if it is not there). Agents that write to one journal at the same time lose none of each other's turns.

## Activity

What the agent is doing now, for a host that shows it: a snapshot, and one listener for every change to it. Neither needs anything at construction.

```ts
agent.activity()          // now, as plain data
agent.on((e) => { … })    // each change
agent.cancel(item, { by, reason })   // stop something it lists
```

```ts
agent.on(() => show(agent.activity()))   // enough for a view: a listener that hears of a change finds it in the snapshot already

agent.on((e) => {
  if (e.kind === "worker" && e.event.kind === "tool") log(e.agent, e.event.state, e.event.call.tool)
})
```

Facts only: what is the case, and since when (epoch milliseconds). Nothing is scored, summed up or put into words; those are the host's.

| In `activity()` | What | Its events |
| --- | --- | --- |
| `agent`, `conversation` | who | |
| `turn` | the turn (`id`, `reason`, `focus`, `attempt`, `startedAt`…) and its `state`: `starting`, `active`, `stopping`, `ending`; null: none | `turn_starting`, `turn_started`, `turn_stopping`, `turn_ending`, `turn_ended` |
| `next` | a turn due by itself, and when: a resend, a follow-up, one owed to background work | `turn_ended`, `recovered`, `task` |
| `held` | streams with something unread that wake nobody now, the rule that holds each (`by`), and until when | `held` |
| `approvals` | the runtime's requests nobody answered yet (`requestId`, `type`, `since`, and the `turn` it was asked in, if in one) | `approval`, `approval_ended` |
| `tasks`, `background` | the runtime's background work; the idle work running; each with `cancellable` or `stopping` | `task`, `background` |
| `calls` | tool calls in flight: `id`, `tool`, `title?`, `origin` (`kit`, or `runtime` for the runtime's own), `stream?` (its scope's, for the kit's), `startedAt`, `parent?`, and `askedAt` while `approve` is being asked about it | `tool`: `started`, `asked`, `answered`, `ended` with its `outcome` |
| `work` | what plugins have under way beside turns: an async tool's job, a crew's task with its `status` and the `agent` that does it; `cancellable`, or `stopping` once it was cancelled | `work`: `started`, `changed`, `ended` |
| `runs` | its other runs that are open, or wait to be, each with its `state` (`opening`, `open`, `closing`, `waiting`, `failed` with `error` and `retryAt?`) and its own `activity`; absent without `runs`. All that is not in here is the main run's, but for `work` and `workers`, which are the agent's | `run`: `{ run, event }`, where `event` is `opening`, `open`, `closing`, `closed`, `waiting`, `failed`, or any event of that run's |
| `workers` | the agents it spawned and did not close, each as its own `activity()` | `worker`: `{ agent, event }`, where `event` is `opened`, `closed`, or any event of that agent's |

The part of the run is `Run.activity()` (`run.md`, "What it is doing now"). A peer of the bridge protocol gets what concerns its chats, as far as the host shows it (`serveBridge({ activity })` and `follow(agent)`, `bridge-protocol.md`, "What is going on").

- **`agent.on` is the one stream.** It was the run's events (`RunEvent`), and it still is: they are the turn, the holds, the requests. What goes on beside the run is added to it (`AgentEvent`) instead of on a bus of its own. A worker's events come inside `worker`, and another run's inside `run`, so a `turn_started` that is in neither is the main run's. A throwing listener is ignored.
- **`warn`** is no change to the snapshot. It says once for each agent that something the host gave does less than it could, and why (`code`; `text` for a log). There is one so far, `approve_only_for` ("Approvals through the inbox", `onlyFor`).
- **What is promised of the order.** A turn's state, `calls`, `work`, `approvals` and `workers` change in the same step as their event is said, a worker's too: the events alone give the same picture as the snapshot, at every event. A worker's `opened` comes before any other event of its own, and `closed` after them. `next` can be there a moment before `turn_ended` says it. Between two agents, or a worker's turn and the crew's `work`, no order is promised: a task can be `running` before its worker's turn has started, or after.
- **A call the runtime makes to a kit tool** is seen from both sides. By one id it is one call (`started` is said again when the kit takes it over). Under a name and an id of the runtime's own (an MCP host tool), the kit's call has the runtime's as `parent`, but only when a single open call can be it; between two alike, nothing says which.
- **A call of the runtime's still open when its turn ends** ends with it, with no `outcome`.
- **An ask that outlives its call is in the record, not here.** A held call that fails `held`, or an `ask_person`, waits for nothing in this process: `openAsks(inbox, { member })` reads those that are open.
- **Closed**, an agent does nothing: the snapshot is empty, and the stream of events is over, the agents it spawned included. A turn that was running or starting is not told to end (`run.md`). What it goes on with at the next start is in the store.
- It keeps nothing, but for the names of work that ended lately (for `already_over`, below). What happened in past turns is the journal's and telemetry's, fed from the same events.
- Not in it: what a runtime's own sub-agents call (telemetry has it), inputs and results (`calls.onEvent` gives them, masked), whether a runtime can be reached (nothing knows until a turn fails, and then `turn_ended` and `next` say so).

### Cancelling

`agent.cancel(item, { by?, reason?, agent? })` stops one thing the snapshot lists. `item` is the item as it is listed, or only what names it: `{ plugin, id }` for `work`, `{ name, startedAt? }` for `background`, `{ taskId }` for `tasks`. For what a worker has under way, `agent` is that worker's id. What is `cancellable: true` can be; what does not say so cannot.

```ts
for (const w of agent.activity().work)
  if (w.cancellable) await agent.cancel(w, { by: person, reason })   // "cancelled"
```

| It returns | |
| --- | --- |
| `cancelled` | this call cancelled it, and that is recorded |
| `already_over` | it had ended, or was told to stop before this; nothing was done or written |
| `not_cancellable` | it is listed, and nothing can stop it |
| `not_found` | no such work is listed, nor ended lately (the last 256 of `work`, 64 of the run's); or the agent is closed |

| Work | What a cancel does | Where it can be read |
| --- | --- | --- |
| an `asyncTool` job | its `signal` aborts, and its outcome is written at once, as a finished job's is: an entry in the stream that wakes the agent, with `data: { job, tool, ok: false, error: "cancelled", by }` | the stream |
| a crew's task, queued or running | `crew.stop(task, reason, { by })`: the crew writes `cancelled` in the task's stream, which wakes the lead as a failure does, and its worker is released | the task's stream; `crew.timeline`: `stopped`, by whom |
| idle work | its `signal` aborts; the next idle work begins once it has stopped (`run.md`, decision 9) | the `background` event `cancelled` with `by` and `reason`; telemetry keeps `by` |
| the runtime's `tasks` | the runtime is asked to stop it, where the driver has `stopTask` and the session can; otherwise nothing: `not_cancellable`. If the runtime does not agree to, the run says so (`error`), and the task is listed as `cancellable` again | the `task` event `cancelled` with `by` and `reason`, then `ended` once it stopped; the journal and telemetry keep `by` |

- **It is `cancel`, not `stop`.** `run.stop()` is the turn, which goes on to policies and follow-ups; a cancel ends one piece of work for good. The outcome was already called `cancelled`, as a tool's error and as a task's status.
- **Stopping is listed.** From the call on, the item says `stopping` instead of `cancellable`, and it leaves the snapshot when the work has in fact stopped: work that ignores its signal stays there. The agent is told of a cancelled job at once all the same, and what the job still returns is dropped. As with a timeout, what it had done by then is done.
- **Two at once:** one gets `cancelled`, the other `already_over`. The record has one end, by the first. The same goes for a crew's worker that reports `done` in the moment between the look and the stop: whichever is written first is the end (`run.md`, "A round of a task ends once").
- **A held call is not work yet.** An `asyncTool` call that waits for an answer has no job, so there is nothing to cancel (`not_found`): refuse it instead. Once it is allowed, its job is listed like any other. A cancelled task takes its worker's held calls with it, and says so ("Run on the answer").
- **A cancelled task sends nothing more.** A resend or a follow-up its worker still had to come is dropped, one a restart brought back too, and does not go when the task is reopened.
- **It rejects** when the cancel could not be done or recorded. The item is then `cancellable` again.
- **It is a person's or the host's act, not the agent's.** Tool policies (`holdWidening` among them) and `approve` do not see it: they decide what the agent may do in a turn (`agent.call` is a call as the current turn, and fails between turns). Like `run.stop`, `crew.stop` and `agent.answer`, who may do it is the host's to check. `by` is recorded as given. Without one the entry has no `by`: the host did it, and no member is named (a task's timeline shows `crew`, which wrote it).

## Telemetry

`createAgent({ telemetry: createTelemetry({ sinks, content?, blobs? }) })` (`@rien7/agent/telemetry`) records every participant's facts: the agent and the workers it spawns. Each turn is a trace. It holds the context the turn was sent with (each block's level, what was lowered or skipped), its model calls, its tool calls (kit, MCP and the runtime's own, nested by parent, with each tool's own `facts`), notices, approvals and the idle decision after it. Idle work is a span of its own, and the tools a session carries are a point whenever they change. Plugins add their own through `ctx.telemetry` (`memory` its hints and upkeep jobs, `crew` its workers, MCP plugins their connections). Content is off by default: `masked` adds masked inputs and summaries, `full` adds texts as blobs. Without `telemetry` nothing is recorded. The details are in `telemetry.md`.

## Files

`files: InboxFiles` is the host's say over files, and both members are optional:
- `attach(file, reader, use)` turns what the agent names in `message_post`'s `files` (a path it wrote, a URL) into an `Attachment`. Returning null refuses it. Without `attach`, `message_post` takes no files.
- `open(attachment, reader, use)` brings an attachment to a local path. With it, the agent gets `attachment_open` (an entry's files, by `#seq` and `name`), and image attachments reach the runtime as images, unless `run.image` is given.

`use` says what the call is for: `{ inbox, stream, seq?, run? }`. `stream` is the one posted to, or the one the opened entry (`seq`) is in. `run` is the run that asks, absent for the main one, and `inbox` is as that run has it (see "Several runs"). A run other than the main one opens only what is attached in its own streams, and posts only into those. What it may *send* is for `attach` to say, since only the host knows what a path or a URL is. `findAttachment(inbox, reader, is)` (`@rien7/agent/inbox`) gives the newest attachment that fits, among the last 500 entries of each of those streams (`{ entries }` for another number):

```ts
attach: async (file, reader, { inbox, run }) =>
  run === undefined ? local(file) : findAttachment(inbox, reader, (a) => a.uri === file)
```

`is` is asked for every attachment looked at, so it only compares and does no IO. Do not call `open` in it, which may fetch each of them. An agent names a file by the path `open` gave it. Where that is not the attachment's `uri`, as with `fileCache`, keep the `uri` of each path `open` gives, and compare with that.

Helpers for a host on one machine:
- `localFiles({ roots })` is an `attach` that allows existing files under those directories only. It follows symlinks first.
- `fileCache({ dir, fetch })` is an `open` that keeps one copy per uri. `fetch` returns the bytes (a URL, a messenger's file id, a blob key), and an absolute path uri is used as it is.

## API

```ts
const agent = await createAgent({
  id, inbox, runtime, conversation?, plugins?, chat?,
  instructions?, skills?, tools?, mcp?, deny?, sources?, resolvers?,  // capabilities, before the plugins'
  inboxTools?, inboxText?, answered?, files?, recall?, trace?, context?, store?, contextStore?, index?, kv?, runStore?,
  calls?: { policies?, widening?, onEvent?, catalog? }, toolPolicies?, approve?, telemetry?, mounts?, runs?,
  meta?, wake?, turnPolicies?, run?, now?,
})
agent.start() / close() / call(name, input) / tools() / answer(id, decision) / run / engine
agent.activity() / on(listener)   // what it is doing now, and every change ("Activity")
agent.links() / retryBridge(id)   // how its bridges stand with their platforms ("Bridges, contacts and other agents")
agent.plugins()                   // its plugins and how their parts stand ("External plugins", plugins.md)
agent.domains()                   // the discoverable tools' domains, with the mount points they can be used at
agent.mountsChanged()             // the mount points or their values changed ("Mount points"); resolves once servers follow
agent.skills()                    // its skills: who gave each, who may use it, what it takes ("Instructions and skills")
agent.reconnect({ plugin, id })   // connect to a `reconnectable` part now: "ready" | "failed" | "not_found"
agent.login({ plugin, id }, { redirectUrl?, agent? })   // begin a person's login to a `loginable` part: { url, state, expiresAt }
agent.completeLogin(state, callback)   // the address the browser was sent back to, or the code
agent.logout({ plugin, id })      // delete the stored login
agent.serverFetch({ plugin, id }, { agent? })   // the host's own requests to a `fetchable` part's server: (url, init?) => Response
agent.trustSubject({ plugin, id })   // what a `trustable` part would run now: { hash, command, args, cwd, env, files }
agent.trust({ plugin, id }, { hash, by })   // a person's approval of what they saw
agent.untrust({ plugin, id })     // revoke it, and stop what runs
agent.cancel(item, { by?, reason?, agent? })   // stop work it lists: "cancelled" | "already_over" | "not_cancellable" | "not_found"
agent.runs()                      // those that are open, the main one first: { id, conversation, run, engine, tools(), domains() }
agent.openRun(id)                 // open one now; rejects when it cannot be
agent.runsChanged()               // `runs.of` or a spec would answer otherwise: take it now
agent.forgetRun(id)               // close it, and delete what is kept of it

assemble(kit, spec)   // the parts without a run: { engine, driver, source, tools(), classify, turnPolicies, call, answer?, activity, cancel, cancelIn, on, skills, mountsChanged, carry?, mayWrite, observeRun, bindRun, start, close }
```

`answered(post, answers)` is what follows when a post answers entries of other streams (`message_post({ answers })`). The default marks those streams done up to them, so they get no reminder and no longer wait; a host may replace it.

`context` tunes the agent's context engine (`limits`, `shares`, `policy`, `rates`, `renderer`, `required`, `openingBlocks` of `ContextOptions`, see `context.md`). The engine's default limits are shares of the window, small per turn: a host whose instructions or notes are longer than that gives its own `limits` (`Infinity`: none), or they are lowered to a line. `required` names sources a session is not opened without. An agent that is spawned takes them from its own options.

`turnPolicies` come after the plugins' (always first); the default is an answer reminder and transient retries.

A `RuntimeAdapter` is `attach(conversation, meta?, wants?)` returning `{ host, driver(engine), setTools(tools), answer?, close() }`, and `carries?: { mcp?, deny?, skills?, tools? }`. `meta` is a worker's task and profile plus what the profile adds; `wants` is the plugins' `mcp` and `deny`, and the `tools` of its own a run is to have (`runtimeTools`; absent: all). An agent's `runtime` and `meta` are its own, so a spawned worker can run elsewhere.

Adapters are packages of their own, and the kit and the packages under it name no runtime. Two adapters exist: `@rien7/agent/oar` (oar, and through it the runtimes oar runs) and `@rien7/agent/pi` (pi's agent loop, in this process). A root test (`test/runtimes.test.ts`) keeps any other package from naming a runtime's SDK. An adapter gives:

- a `ContextHost`: open, resume, send, `holds`, `observed`, and `compact` where the runtime can, over its sessions, with the `Surface` it really has;
- a `Driver`: the runtime's events as the run's, steer, abort (`driverContract` in `@rien7/agent/run/testkit`);
- `setTools`: the kit's bound tools, served to its sessions the way that runtime takes tools (an MCP server for oar, in-process tools for pi);
- where it can, `describe`, `answer` and `answerQuestion` for the runtime's own requests, and the `carries` it really supports.

Every adapter passes `runtimeAdapterContract` (`/testkit`). Its fixture gives the adapter over a model that runs until aborted on "wait" and answers otherwise, and a `callTool` that calls a tool the way the runtime's model would. The contract checks that a message runs a turn to its end, that tools reach the runtime and run through the kit's policies (a denied call and an invalid input are refused), that a stop ends the turn, that turns still end after the opening changed (the session was refreshed, and is kept, or replaced), and that what the adapter does not carry fails assembly.

- `piAdapter({ session(conversation, meta) => ({ model, streamFn, thinkingLevel?, getApiKey? }), store? })` (`@rien7/agent/pi`). One pi `Agent` is one session.
  - The opening is the system prompt's `opening` section. A refresh appends a system message that replaces that section, so the transcript and the provider's cache of it stay.
  - pi keeps no transcript, so the adapter keeps one per session in `store` (pass the kit's kv, `prefixKv(kv, "pi/")`). A session recorded there resumes after a restart; with the default in-memory store a restart opens a new one. A session that a newer one replaced is forgotten when it is closed.
  - A process that dies within a tool call leaves the call without its result. As the session resumes, `repairTranscript` gives it one marked as an error, which says that the outcome is unknown and to check first. The tool is not run again. A result without its call is dropped. `onError` is told what was repaired.
  - pi has no compaction, so the engine recycles instead: at an idle point, once the context reaches `compactShare` of the window (reason `window`).
  - A request the provider refuses as too large fails the turn as `input_too_large` and counts as a full window, so the session is recycled as that turn ends. The turn goes on once in a new session when it had done something (`run.md`, `resendOverflow`).
  - It carries only `deny` and `tools`, since pi has no tools of its own to disable. MCP servers go through the kit (`mcpPlugin`), and skills are listed in the opening with `skill_read`.
  - `meta.session` is laid over the session options, for example a profile's model. `adapter.host` gives the live pi sessions.

- `oarAdapter` (`@rien7/agent/oar`) passes `meta` to `sessionOptions(conversation, meta)` and lays `meta.session` over the result (a shallow merge). It shares one `oarHost`, serves each conversation's tools over MCP (`serve: serveMcpTools`), adds the plugins' servers to `mcpServers` and their denials to `disallowedTools`, writes skills under `skills.root` when given (see "Instructions and skills"), answers approvals through `Session.answerApproval`, and closes the session and server on `close`. What the runtime refuses it reads from its declaration (`declarationOf`: the runtime's static `refusedSessionOptions` under what it declares for the installation, as oar's `installedSessionCapabilities`). The served entry carries a bearer token in `headers`; a runtime that attaches no MCP entry with a credential (`mcpServerCredentials`) gets the tools through `bridge` instead, when the host gives one and the runtime takes stdio entries and `env`: a stdio entry with no `env` that starts the host's program as `mcpBridge` (`runMcpBridge`) on the served URL, the `Authorization` in the session's environment (`oarDefaults.adapter.bridgeEnv`). The session's environment reaches the runtime's own tools too, so the token does (it reaches only the served tools, on loopback, while they are served). Without a bridge such a runtime cannot have the tools: `setTools` throws (`failure: "refused"`), so the agent does not start. An open the runtime refuses (`UnsupportedOptionError`) fails as `refused` (`asRefused`), which the run does not try again as it is.
  - It `carries` `mcp` and `deny` unless the runtime refuses `mcpServers` or `disallowedTools`, so such a plugin fails at assembly rather than at the first open. It `carries` `tools` for the runtimes in `LIMIT_TOOLS` (Claude Code), with the options of `limitTools`.
  - A set of tools that shows the runtime nothing new (the same names, descriptions, schemas and annotations) is not sent again; a served call always runs the newest binding.
  - A resume that fails because the runtime keeps the session but will not open it now (archived, or held by another controller: oar's `SessionUnavailableError`), or because it could not list sessions to check the cwd, fails the call and keeps the session, so the native conversation is not lost; the next call tries again (`resumeGone`; `gone` replaces it). Any other failure replaces the session.
  - An open refused for the opening's option, which the runtime had not declared, is tried once with the other one (`systemPrompt` for `appendSystemPrompt`, or back), and later opens use it; when both are refused the open fails with the runtime's error.
  - A message's images, for a session that takes none (`capabilities.images` false), go as their paths after the text (`imagesText`), in a prompt or a steer.

See `examples/personal-agent`, about 200 lines on the kit: a chat, memory, reminders, a crew, asks, the journal and screening.
