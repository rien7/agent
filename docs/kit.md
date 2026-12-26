# Kit

`@rien7/agent-kit` puts the packages together into agents without fixing what kind of agent they are.

## What is fixed

An agent is **a member of inbox streams with one run**. It is woken by entries, it speaks by posting (zero, one or many messages), and its own output text is its thinking. That much is the premise; everything else is a choice:

| Choice | Where it is made |
| --- | --- |
| The product's shape (one chat, a team group, many customers, a crew) | Which streams the host creates and who is in them; `chat` puts one stream's messages straight into the turn's text |
| Which runtime | A `RuntimeAdapter`: `oarAdapter` (`/oar`), `scriptedAdapter` (`/testing`), or your own |
| Where state lives | The stores the host passes: inbox, memory, context (`contextStore(conversation)`), run, reminders |
| What the agent can do and knows | Plugins |

## Plugins

```ts
interface AgentPlugin { name: string; setup(ctx: PluginContext): PluginParts }
```

`PluginContext` gives the agent's id, conversation, inbox, runtime, clock, the current turn, and `assemble(spec)`, which builds another participant on the same runtime (a crew builds its workers this way).

`PluginParts`, every part optional:

| Part | Effect |
| --- | --- |
| `sources` | context sources (`@rien7/agent-context`) |
| `tools` | `{ tools, scope(turn) }`: tools of one scope type with how that scope comes from the turn; every set is derived from one `TurnScope { agent, conversation, turn, stream? }` |
| `resolvers` | their refs become readable through recall |
| `owns` | capabilities the host takes from the runtime (`memory`, `schedule`) |
| `classify(item)` | a wake class for an inbox item, or undefined to pass to the next plugin and then the default |
| `policies` | turn policies, before the defaults |
| `start` / `close` | lifecycle |

Built in:

- `memory({ store?, space?, index? })` gives notes as stable context, `memory_*` tools attributed to the turn, and notes readable by ref.
- `crew({ … })` adds the lead tools and the open-tasks block, and wakes the lead for reports. Each worker is assembled with only `task_report` plus its plugins; `crew()` returns the `Crew` for a UI. Options:

  | Option | What it changes |
  | --- | --- |
  | `profiles: { name: { description, runtime?, meta?, plugins?, recall? } }` | Kinds of worker. The lead picks one with `task_start({ profile })`; their descriptions are listed in the tool's description. A profile can run on its own runtime and pass `meta` to it, such as `session: { model }` for oar. The chosen profile is kept in the task's record. |
  | `choose(input)` | the profile when the lead names none |
  | `worker: { plugins?, recall?, member? }` | what every worker gets; its member in the task |
  | `max` | workers at once (default 3); the rest queue |
  | `wakeOn` | reports that wake the lead (default question, done, failed) |
  | `prefix`, `text` | tool names; the reminder, resume and worker texts |
  | `run` | worker run options; their `policies` come after the crew's report reminder, which always stays |
- `reminders({ store?, stream?, clock? })` adds `remind`, `reminder_list` and `reminder_cancel`. A due reminder is written into the stream the turn was about, as a `system` clock, which wakes the agent. Reminders are kept in a `ReminderStore` (`memoryReminderStore`, `kvReminderStore`), so they survive restarts; overdue ones fire at start.

Always on, and configurable:

- inbox tools (`inboxTools: false | { prefix }`);
- recall over the agent's streams plus every plugin's resolvers (`recall: false`);
- the runtime trace (`trace: false`).

## API

```ts
const agent = await createAgent({
  id, inbox, runtime, conversation?, plugins?, chat?,
  inboxTools?, recall?, trace?, contextStore?, index?, runStore?,
  wake?, policies?, run?, now?,
})
agent.start() / close() / call(name, input) / tools / run / engine / on(listener)

assemble(kit, spec)   // the parts without a run: { engine, driver, source, tools, classify, policies, call, start, close }
```

A `RuntimeAdapter` attaches a conversation with optional `meta` (a worker's task and profile, plus what the profile adds): `{ host, driver(engine), setTools(tools), close() }`. `assemble` takes its own `runtime` and `meta`, so participants of one agent can run on different runtimes.

- `oarAdapter` passes `meta` to `sessionOptions(conversation, meta)` and lays `meta.session` over the result (a shallow merge). It shares one `oarHost`, serves each conversation's tools over MCP (`serve: serveMcpTools`) into its session options, and closes the session and server on `close`.
- Tool names must be unique across plugins; a clash throws at assembly.

See `examples/personal-agent`, about 110 lines on the kit: a chat, memory, reminders and a crew.
