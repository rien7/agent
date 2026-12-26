# Kit

`@rien7/agent-kit` puts the packages together into agents without fixing what kind of agent they are.

## What is fixed

An agent is **a member of inbox streams with one run**. It is woken by entries, it speaks by posting (zero, one or many messages), and its own output text is its thinking. That much is the premise; everything else is a choice:

| Choice | Where it is made |
| --- | --- |
| The product's shape (one chat, a team group, many customers, a crew) | Which streams the host creates and who is in them; `chat` puts one stream's messages straight into the turn's text |
| Which runtime | A `RuntimeAdapter`: `oarAdapter` (`/oar`), `scriptedAdapter` (`/testing`), or your own |
| Where state lives | The stores the host passes: inbox, context (`contextStore(conversation)`), run, plugins' `kv(namespace)` |
| What the agent can do and knows | Plugins |
| What its tools may do | Tool policies and `approve` |

## Tools: one call path

The kit owns the call path; `@rien7/agent-tools` owns the call (see "The boundary with the kit" in `tools.md`). Every kit tool, whoever calls it, goes through `invoke` with:

1. the scope: `TurnScope { agent, conversation, turn, stream? }` from the run, then the set's own scope derived from it (null between turns or when a set refuses: `denied`);
2. tool policies, in order: the kit's (`tools.policies`), the participant's (`toolPolicies`, a profile's for workers), the plugins' (`toolPolicies`). All of them see `TurnScope`;
3. a hold goes to `approve({ kind: "tool", … })`; without `approve` it fails `held`;
4. events to `tools.onEvent(event, turn)` and plugins' `observe.tool`.

A `BoundTool` is `{ tool, call(input, { signal?, callId? }) }` with all of that bound. Adapters only carry it (oar: `hostTool`), and `agent.call(name, input)` takes the same path, so there is no way around the policies.

| Need | Interface |
| --- | --- |
| Many tools | a set with `exposure: "discover"` is behind the catalog (`tools_search`, `tool_describe`, `tool_call`; options in `tools.catalog`); inner calls meet the policies |
| Tools that change | a set's `tools` may be a function; the plugin calls `ctx.toolsChanged()`. Discoverable ones change at once; carried ones go to `setTools` (a runtime may only see them in its next session) |
| Work longer than a call | `asyncTool(ctx, spec)`: a receipt at once; the result is written into the turn's stream by a `system` member and wakes the agent. Aborted at close or past `jobTimeoutMs` (30 min); not kept across restarts |
| Images in a result | `ok(value, text, [{ kind: "image", data, mediaType }])` |
| Two plugins with the same names | `withPrefix(plugin, "gh_")`; a plugin's own `prefix` option is better when it has one (its texts name its tools) |
| Names | unique across the agent; a clash throws at assembly |

**Outside the call path.** MCP servers a plugin brings (`mcp`) and the runtime's own tools (`deny` disables them by name) are the runtime's: kit policies do not see their calls. The adapter must say it `carries` them, or assembly throws. The runtime's permission requests go to the same `approve` (`kind: "runtime"`), and so do its questions (`kind: "question"`). The adapter `describe`s what a request asks, or returns null when it serves the request itself, and it answers through `answer` / `answerQuestion`. A runtime or question request carries `answer(...)` and a `signal`, which aborts when the runtime stops waiting. `pending` leaves a request open for later, including `agent.answer(requestId, decision)`. With an `approve`, oar sessions open with `approvals` and `userQuestions` set to `"host"`, unless the session options set them or the runtime refuses them.

## Approvals through the inbox

`inboxApprove({ inbox, who?, store?, onceMs?, member?, text? })` returns `{ approve, open(), close() }`, an `approve` that asks people through inbox asks (see "Asks are entries" in `inbox.md`):

- **Where.** In `request.where`, else the turn's stream. If nobody may answer there, the request is denied.
- **Who.** `who(request, stream)`, else the stream's people. An approval is a person's call: agents never answer.
- **Held tool calls do not wait.** A held call gets `pending` and fails `held`. The answer allows or refuses that same call once (for `onceMs`, default 1 h). The answer wakes the agent, which calls again. A second hold of the same call before the answer reuses the open ask. "Always" grants the tool to the request's `principal`, which defaults to the agent. Grants live in `store`.
- **Runtime requests wait in the runtime.** The answer goes to the runtime. A request the runtime stops waiting on is closed.
- **Asked elsewhere.** When the ask is not in the requester's own stream, that stream gets `ask_pending`, then the answer (which wakes the requester for a held call) or the close.

Every ask is written by the `approvals` system member. Its text describes the mechanism (who asks, which tool, the masked input, the policy's reason) and every text can be replaced.

## Plugins

```ts
interface AgentPlugin { name: string; requires?: string[]; setup(ctx: PluginContext): PluginParts }
```

`PluginContext`:

| Member | What it is |
| --- | --- |
| `agent`, `conversation`, `plugin`, `inbox`, `runtime`, `now()`, `turn()` | where it is installed |
| `kv(name?)` | its own storage: `kv("<agent>/<plugin>[/<name>]")` from the host, in memory by default |
| `background(name, task)` | idle-time work: the run gives way to a turn (`task(signal)` is aborted) |
| `toolsChanged()` | read the tool sets again |
| `signal` | aborts at close |
| `spawn(options)` | another agent on the same kit (stores, runtime, kv, tool policies, `approve`), not started; `runtime` may be its own. A crew's workers are spawned agents |

`PluginParts`, every part optional:

| Part | Effect |
| --- | --- |
| `sources` | context sources (`@rien7/agent-context`) |
| `tools` | `{ tools, scope(turn), exposure? }` sets |
| `toolPolicies` | over every kit tool of the agent, after the host's |
| `turnPolicies` | turn policies, before the defaults |
| `resolvers` | their refs become readable through recall |
| `owns` | capabilities the host takes from the runtime's context (`memory`, `schedule`) |
| `mcp`, `deny` | MCP servers for the runtime to attach; runtime tools to disable |
| `classify(item)` | a wake class for an inbox item, or undefined to pass to the next plugin and then the default |
| `observe` | `{ inbox?, run?, tool? }`: they see, they do not steer; a throwing observer is ignored |
| `start` / `close` | lifecycle |

`requires` names plugins that must be installed with it; a plugin offers an API through its own object (`crew().crew()`, `memory().space()`), not a registry.

Not plugins: channels (Telegram, Feishu…) belong to the inbox, not to an agent; the host syncs them.

Built in:

- `memory({ store?, space?, index? })` gives notes as stable context, `memory_*` tools attributed to the turn, and notes readable by ref.
- `crew({ … })` adds the lead tools and the open-tasks block, and wakes the lead for reports. Each worker is an agent (`ctx.spawn`) in chat mode on its task, with only `task_report` plus its plugins, so it has what any agent has: `approve` for its runtime's requests, observers, background work, the kit's kv and tool policies. Workers do not start workers: `crew` among the worker or profile plugins fails assembly. `crew()` returns the `Crew` for a UI. Options:

  | Option | What it changes |
  | --- | --- |
  | `profiles: { name: { description, runtime?, meta?, plugins?, recall?, toolPolicies? } }` | Kinds of worker. The lead picks one with `task_start({ profile })`; their descriptions are listed in the tool's description. A profile can run on its own runtime, pass `meta` to it (`session: { model }` for oar) and bind its workers with policies (`onlyEffects` for a read-only kind). The chosen profile is kept in the task's record. |
  | `choose(input)` | the profile when the lead names none |
  | `worker: { plugins?, recall?, toolPolicies?, approvals?, member? }` | what every worker gets; its member in the task |
  | `approvals: "owner" \| "deny"` (worker or profile) | `owner` (default): the worker's holds and runtime requests go to the kit's `approve`, with the task's origin as `where`, `<lead>/crew/<profile>` as `principal` and the task as `context`. People decide in the stream the task came from, the worker waits (its task is `waiting`), and the lead sees the ask there. `deny`: refused without asking. There is no "lead" mode: an agent's approval is no approval. |
  | `max` | workers at once (default 3); the rest queue |
  | `wakeOn` | reports that wake the lead (default question, done, failed) |
  | `prefix`, `text` | tool names; the reminder, resume and worker texts |
  | `run` | worker run options (`wake`, watchdog…); their `policies` come after the crew's report reminder (default transient retries; no answer reminder: a worker answers by reporting) |
- `reminders({ store?, stream?, clock? })` adds `remind`, `reminder_list` and `reminder_cancel`. A due reminder is written into the stream the turn was about, as a `system` clock, which wakes the agent. Reminders are kept in the plugin's `kv` by default (or a `ReminderStore`), so they survive restarts when the host's `kv` does; overdue ones fire at start.

`postAs(inbox, stream, member, body)` writes as a system member, adding it to the stream first: how reminders and async tools wake the agent.

Always on, and configurable:

- inbox tools (`inboxTools: false | { prefix }`);
- recall over the agent's streams plus every plugin's resolvers (`recall: false`);
- the runtime trace (`trace: false`).

## API

```ts
const agent = await createAgent({
  id, inbox, runtime, conversation?, plugins?, chat?,
  inboxTools?, recall?, trace?, contextStore?, index?, kv?, runStore?,
  tools?: { policies?, onEvent?, catalog? }, toolPolicies?, approve?,
  meta?, wake?, turnPolicies?, run?, now?,
})
agent.start() / close() / call(name, input) / tools() / answer(id, decision) / run / engine / on(listener)

assemble(kit, spec)   // the parts without a run: { engine, driver, source, tools(), classify, turnPolicies, call, answer?, observeRun, start, close }
```

`turnPolicies` come after the plugins' (always first); the default is an answer reminder and transient retries.

A `RuntimeAdapter` is `attach(conversation, meta?, wants?)` returning `{ host, driver(engine), setTools(tools), answer?, close() }`, and `carries?: { mcp?, deny? }`. `meta` is a worker's task and profile plus what the profile adds; `wants` is the plugins' `mcp` and `deny`. An agent's `runtime` and `meta` are its own, so a spawned worker can run elsewhere.

- `oarAdapter` passes `meta` to `sessionOptions(conversation, meta)` and lays `meta.session` over the result (a shallow merge). It shares one `oarHost`, serves each conversation's tools over MCP (`serve: serveMcpTools`), adds the plugins' servers to `mcpServers` and their denials to `disallowedTools`, answers approvals through `Session.answerApproval`, and closes the session and server on `close`.

See `examples/personal-agent`, about 110 lines on the kit: a chat, memory, reminders and a crew.
