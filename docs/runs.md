# Several runs in one agent (design)

Status: agreed, and being built in the steps at the end. What a step has done is told in `kit.md`, `run.md` and `stores.md`; this document goes with the last one.

Today an agent is a member of inbox streams with one run (`kit.md`, "What is fixed"). This lets a host give it several: each has a context conversation, a wake and an inbox list of its own, and they share the inbox, the approvals, the workers and the notes. One, the **main run**, is always there. The others are opened when something comes for them and closed when idle.

The reason to have several is that what one conversation knows must not reach another. So the rule of this design is: **a run other than the main one has what it was given by name, and nothing else.** What the host forgot to say is missing, not open.

## The short of it

- The host gives `runs: { of(stream), spec(run) }`: which run a stream is for, and what that run may have.
- `assemble` is split in two: what is the agent's (plugins, their servers, timers and stores) is made once; what is a conversation's (engine, session, tools, wake) once per run.
- Each run sees the inbox through a **view** that the kit makes. The inbox and run packages stay almost as they are.
- A run says which of the runtime's own tools it has, by default none. Where the runtime cannot be held to it, the run is not opened.
- `TurnScope.run` says whose turn it is; absent, it is the main run's. An agent without `runs` has the same keys, scopes and behaviour as now.
- Five pull requests for the runs (steps 1 to 5), and two independent ones beside them (6 and 7).

## What is in the way today

Read in the code. Those marked ✓ were also reproduced with a throwaway test on 0.13.0.

| What there is one of | What two runs would do to it |
| --- | --- |
| The position in a stream (`seen`), one per member | ✓ A run that reads a stream of another run marks its entries read, and the run they were for is never woken |
| A post's check for newer entries (`held`) | ✓ A post into another run's stream, with something unread there, is held, and the entries are marked read as well |
| Entries the agent wrote | Every run with that reader counts them as posts of its own turn (`TurnEnd.posts`, `posted`), so a reminder to answer may be left out |
| The turn's receipts, one record per agent | ✓ A turn's first write drops the receipts of the other run's turn. Sent again after a restart, that turn does its writes twice |
| `spec.turn()`, `focus()`; "the turn" in skills, telemetry and activity | They hold one turn; two at once are mixed up |
| `approve.applies(agent, …)`, one per agent | A held call would run on whichever run registered last |
| An ask that is shown elsewhere mentions the agent | ✓ The answer also wakes the run whose stream it was asked in |
| The outcome of such an ask, a message in the requester's stream | ✓ With the default `deliver`, it is sent to the outside chats of that stream |
| Lasting grants, kept by agent | An "always" given for the main run would hold for every other |
| The spaces a session was given notes of (`memorySpaces`: "one of these for each conversation") | Two conversations would share one list of what they were told |
| The reports of tasks, the list of tasks and of reminders | Every run would see everyone's |

Setting up a whole agent per run is no way around this: every plugin would be set up again, with its servers, timers, consumers and contacts.

**The view works.** The same test ran two `createRun` with one reader at once, each over a view of the inbox of about 30 lines. Wakes, focus, notices and posts were apart. The main run read the other's stream and wrote into it without moving its position. Neither package was changed.

## What the host gives

```ts
createAgent({
  id, inbox, runtime, plugins, mounts, …,        // as ever: the agent's, and the main run's
  runs: {
    of: (stream) => runIdOf(stream),              // null: the main run
    spec: (run) => ({ plugins: ["notes", "search"], … }),   // null: there is no such run
    idleMs: 15 * 60_000,
    max: 4,
  },
});
```

```ts
interface Runs {
  /** The run a stream is for; null: the main one. Synchronous, and the same answer for the same stream until `agent.runsChanged()`. */
  of(stream: Stream): string | null;
  /** What a run may have, asked each time it is opened. */
  spec(run: string): RunSpec | null | Promise<RunSpec | null>;
  /** How long a run with nothing to do stays open. */
  idleMs?: number;
  /** Most open at once, the main one not counted. */
  max?: number;
}

/** A run other than the main one. What is not given, it does not have. */
interface RunSpec extends Capabilities {
  /** The agent's plugins it has, by name; `host`: the agent's own capabilities. */
  plugins: readonly string[];
  /** Of their tools, those it has. Default: all. */
  tools?(tool: { name: string; plugin: string; effect: Effect }): boolean;
  /** The runtime's own tools it has, in the runtime's names. Default: "none". A runtime that cannot be held to it does not get the run. */
  runtimeTools?: "none" | readonly string[];
  /** Where people are asked what this run asks, and whom an "always" belongs to. Absent: whatever would be asked is refused. */
  asks?: { where: string; principal?: string };
  /** Policies for this run, after the agent's. */
  toolPolicies?: readonly ToolPolicy<TurnScope>[];
  runtime?: RuntimeAdapter;
  meta?: AttachMeta;        // the session's options, with oar
  context?: ContextTuning;
  chat?: string;            // one of its streams, texted in
  conversation?: string;    // default `<the main one's>/run/<id>`
}
```

`Capabilities` are given to this run alone: its `instructions`, `tools`, `sources`, `deny`…

**Why this and not `{ mounts, tools, memory }`:**

- **Plugins are named, not excluded.** A plugin installed later is then not in every run by itself.
- **Mount points stay where they are.** What is open is a matter of the conversation, so `Mounts.points` is asked with the run: `points(run: string | null)`. A run that may not have one is given a list without it. There is no second list to keep in step.
- **Memory is a plugin.** What a run has of it is the plugin's option (below), so the kit's core goes on knowing no notes.

**When the host's functions fail.** If `of` throws or returns `undefined`, the stream is for no run: it wakes nobody, and an `error` event says so. It does not fall to the main run, which can see everything and would answer there. The same goes for a `spec` that is null or throws; it is tried again when something new comes.

**Streams of the kit's own** are not asked about. A task's stream is for the run that started it, a run's own stream (below) for that run, and the notes' hints for the main run. A plugin says so with `PluginParts.runOf?(stream)`, which is asked before `of`.

## The runtime's own tools

A shell or a file tool of the runtime reads what the process can read: another run's notes, the database. No view and no policy of the kit sees such a call. So a run says which of them it has (`runtimeTools`, default `"none"`), and **a run whose runtime cannot be held to that is not opened**: it is `failed`, with the reason, and nothing is sent to a session. There is no warning to overlook. The main run has no such field and is as now.

It takes two things of an adapter, and `deny` is neither. A list of what is forbidden lets through what a later version of the runtime adds, and a name that is wrong forbids nothing and says nothing.

```ts
interface RuntimeWants { …; tools?: "none" | readonly string[] }        // all it may have, not what it may not
interface RuntimeAdapter { carries?: { …; tools?: true } }              // it can hold a session to that, and say what the session has
interface Attached { …; nativeTools?(): Promise<readonly string[] | null> }   // null: it cannot tell (now)
```

| When | What is checked | Otherwise |
| --- | --- | --- |
| Before anything is started | `carries.tools` | not opened: `runtime_tools_unsupported` |
| Each time a session is opened or resumed, before the first message | with `"none"`: the session has no tool of the runtime's, and no MCP server that the kit did not give it | the session is closed; `runtime_tools_differ`, with the names if there are any |
| As each turn begins | the session's own list is within the one asked for | the turn is stopped, the session closed, the same reason |
| It cannot tell | | the same as a difference |

- **Asked again at every opening.** A session that is replaced or resumed is a new process with new options.
- **More than was asked for is a difference; less is not.** A name in the list that the runtime does not have is told as an `error` event.
- **An MCP server from the user's own configuration is a tool of the runtime's** here: it is not on the kit's call path.
- **It is not a sandbox.** With `["Read"]` the run reads every file the process can. A list that is not empty is safe only with a session that is confined by other means.

### What the runtimes can do

Tried on Linux with oar 0.159.1, Claude Code 2.1.296 and codex-cli 0.162.1. The sessions were pointed at a stand-in for the model that kept the requests, so this is what the model was offered, and not what an option says it does.

| | Claude Code | Codex |
| --- | --- | --- |
| Allow-list | **Yes.** `launchArgs: ["--tools="]`: none of its own; `["--tools=Read"]`: that one. The kit's served tools stay | **No** |
| Deny-list (`disallowedTools`) | Works by name. A name it does not know is ignored without an error: with only a wrong one, all its tools were there | MCP tools only; for a built-in the open is refused. **`carries.deny` is true all the same**, since the option itself is not refused |
| After a resume | Has to be given again. A session begun with `--tools=` and resumed without had every tool | (does not matter) |
| Says what it has, before a turn | With none, `contextBreakdown()` has no `System tools` category; with any, it has one, without names | No |
| Says what it has, in a turn | The `init` event lists the tools by name. It was there about 50 ms before the request to the model, and agreed with it (it says `Task` for what the request calls `Agent`) | No: its inventory is `mcp-only` |
| **A run with `"none"`** | **opened** | **not opened** |

**Codex, in more detail.** With every feature turned off that has a switch (`features.shell_tool`, `unified_exec`, `view_image`, `apps`, `plugins`, `browser_use`, `multi_agent`… `=false`, and `web_search="disabled"`), the shell was gone. `apply_patch` was not, nor the tools that read MCP resources. The tools for sub-agents went only with a switch of another name again (`agents.enabled=false`, tried together with three others). They are functions inside one tool, `exec`, so they are in no list of tools, and another model of the same installation had others. A switch that works today is thus no promise, and nothing reports what is left. `sandbox_mode` limits writing, not reading. A host whose agent runs on Codex gives such a run another runtime (`RunSpec.runtime`), or has none.

**Other runtimes** do not say `carries.tools` until each was tried in the same way. The pi adapter of this repository has no tools of its own, so it can say it.

**What the oar adapter does for Claude Code** (step 3):

- It adds `--tools=<names>` to `launchArgs` at every open and resume, in the form with `=`: a separate empty argument works too, but is easily lost. A host's own `--tools` beside `runtimeTools` is refused.
- It adds `userConfiguration: "exclude"`, unless the host set it. Without it the session also had the user's instruction files, memory and MCP servers. **This is about text and not about tools:** the prompt of a session without any tool still named the user's memory. Files of the project (`cwd`) are read all the same, so such a run should have a `cwd` of its own, with nothing in it.
- `approvals` and `userQuestions` set to `"host"` go with it: no tool came back.
- An unknown flag ends the process at once, so an older Claude Code without `--tools` fails to open and does not open with everything.

## What a run has, and what is shared

| Shared, once per agent | Of each run |
| --- | --- |
| The inbox and the member id | The view of it: list, unread, wake, notices |
| Plugins' `setup`, `start`, `close`; their servers, logins, timers, consumers, stores | The plugins it has, and of those the tools |
| Contacts, `identify`, `route`, `knows`, `posting`, `writesTo` | Context engine, session, opening, trace, recall |
| `agentPeers`' budgets | Its wake state and its record (turn, next, background work) |
| The crew, its limit of workers and its tasks | Whose task it is; the list of its own tasks |
| `approve`, held calls, grants | Where it asks, and whom a grant belongs to |
| `MemorySpace` objects | Which it can name, what of each, and what it was told of (deltas) |
| Bridges and `sync` | Typing for its own turns |
| Telemetry's sink, the journal | Its turns in them, with `run` |
| The ceilings on turns driven by agents and by nobody (`agentPerMinute`, `autoPerHour`) | |

The ceilings are there to limit cost, so they count over all runs. `createRun` needs one small option for it: the counts come from outside.

### The inbox view

| | The main run | Any other |
| --- | --- | --- |
| Woken by, told of, listed (`inbox_check`) | its own streams | its own |
| Read, recall, `context_resolve` | all the agent's streams | its own; another is `not_found` |
| Write (`message_post` and every plugin's tool) | all | its own; another is `denied` |
| Mark done | its own | its own |

- **Reading another run's stream moves nothing.** It is a `peek`, always.
- **Writing into one** is checked against what this run read there in this turn. The entries it is held with are not marked read. This needs an option on `inbox.append` (`keep: true`: held entries stay unread), so that it is one step in the store.
- **Every entry a run other than the main one writes has `data.run`.** From it each run knows which posts are its own, also after a restart. No bridge sends it: the bridge protocol takes only actions and asks from `data`.
- **What another run said in a run's stream, the run has to be told.** Its session does not have it, and to the inbox it is the agent's own entry, so never unread. The next turn there gets it in a block ("written here by you, from another conversation"). A turn that is running gets a notice. How far a run was told is kept with its record.
- **The streams are the boundary, not the tools.** The view is what the tools, recall and plugins' tools are given, so none of them has to check.

## Opening and closing

```
closed ──(something for it)──► opening ──► open ──(idle for idleMs)──► closing ──► closed
```

- **It opens** when an entry comes that is for it, when a held call of it is allowed, when a task of it reports, or by `agent.openRun(id)`. At the start, those open whose streams have something unread that would wake them, or whose record has a turn to finish.
- **It is idle** when it has no turn, nothing due (a resend, a follow-up, a wake that waits for quiet), no work of the runtime's, and no idle work. Its workers do not keep it open: their reports open it again. `RunActivity` gets `due?`, the time of the next decision, since that is not visible now.
- **Closing** ends the session and its process, stores the context, and keeps the record. The next time, the session is resumed, or opened anew with the hand-over, as after a restart.
- **One thing at a time for each run.** Opening and closing are queued by id, and after a close the inbox is looked at once more, so an entry that came in between is not lost.
- **`max` reached:** the run that has been idle the longest is closed. When none is idle, the new one waits. Its entries stay unread, and `activity()` lists it as `waiting`. The main run never waits.
- **One that fails to open** is `failed`, with the reason, and tried again with a growing delay. The others go on.
- **Forgetting one.** `agent.forgetRun(id)` closes it and deletes its keys. Its streams and notes are the host's to delete.

## Plugins

`setup` runs once, as now. Two additions:

```ts
interface AgentPlugin {
  /** It can be used in several conversations at once. Without it, a run that names the plugin is not opened. */
  runs?: true;
}
interface PluginParts {
  /** What this plugin gives one run, beside its other parts. Called for the main run too. Null: nothing there. */
  run?(run: PluginRun): RunParts | null | Promise<RunParts | null>;
}
interface PluginRun {
  id: string | null;          // null: the main run
  conversation: string;
  inbox: Inbox;               // the view
  turn(): TurnScope | null;   // this run's
  kv(name?: string): KeyValue;
  poke(): void;
  background: PluginContext["background"];
  signal: AbortSignal;        // aborts when the run closes
}
type RunParts = Capabilities & Pick<PluginParts, "turnPolicies" | "toolPolicies" | "close">;
```

- A plugin whose tools go by the `TurnScope` they are given only needs `runs: true`. One that keeps something per conversation (what a session was told, a list of what is open) moves it into `run`.
- **The mark is needed because the mistake is silent.** A source that keeps state in `setup` works with one conversation and leaks with two. So it is code that refuses, not a line in the documentation.
- `ctx.turn()`, `ctx.conversation` and `ctx.poke()` stay the main run's. `ctx.turns()` is new and gives all that are running; "is the agent busy" is a question for that one.
- `ctx.inbox` stays the whole inbox. Code that acts for a turn takes the view from `run`.
- `observe.run(event, run)` and the journal get the run's id. `observe.tool` has it in the scope.
- `ctx.trace(conversation)` finds the live engine of any open run. A policy has to pass `scope.conversation`, not `ctx.conversation`.
- Changed tools or mount points are taken by every open run. A server is needed when any run has an open mount point for it.

**The kit's own:**

| Plugin | Change |
| --- | --- |
| `crew` | `Task.run`, kept in the task's first entry. A run lists and steers its own tasks, the main run all. `worker` and a profile may be functions of the task, so a worker gets what fits the run that sent it. For a run with `asks`, its workers' approvals go to `asks.where`, and their questions to the run and not to the people of the origin |
| `reminders` | `Reminder.run`. A run lists and cancels its own, the main run all. When due it is written where it was set, which wakes the right run |
| `memory` | `forRun?(run) => { space?, spaces? } \| null`, and a list of what was given for each run. Upkeep stays with the main run; its evidence is by default from the main run's streams only |
| `contacts` | None in the sending itself: the view refuses a stream that is not the run's. `contact_list` is the host's to leave out with `tools` |
| `agentPeers` | Budgets go by stream, so they hold. "Reading is enough" is applied to the streams of the run whose turn ended |
| MCP servers | One connection for all runs. A form without a call goes to the main run |

### Notes: part of a space

Several runs can share one space and see a different part of each. That belongs in the memory package, and is of use without runs:

```ts
narrowSpace(space, {
  read: (key) => boolean,
  write: (key) => boolean,
  entry?: string,        // the note that takes the entry note's place in the opening
}): MemorySpace
```

What cannot be read does not exist in it: not in the list, search, links, findings or deltas, and not in the text of an error. A write goes to the one `MemorySpace` underneath, with its guard, versions and watchers, so what one run writes reaches another as a delta. The guard counts how much a write removes against the visible part, or a run with one note could empty it.

## Approvals

- **Where.** A request of a run goes to `asks.where`. Without `asks` it is refused at once: its own stream is where the people are who should not decide this. This holds for tools, for the runtime's own requests, for its questions and for forms.
- **Who a grant is for.** Default `<agent>/run/<id>`, as a crew has `<agent>/crew/<profile>`. So an "always" given for the main run does not reach the others, nor the other way round. A host that wants one for all its runs of a kind gives `principal`.
- **Which run is meant.** `HeldCall.turn` has `run`, as every `TurnScope`. The key of a held call has the run in it, so the same call by two runs is two asks.
- **Running it when it is allowed.** The agent registers one `applies`, which opens the run of the call if it is closed and runs it there: its tools, its policies, its mount points as they are then. If `spec` no longer knows the run, the call is not run, and the ask says so.
- **The answer wakes the run that asked.** The ask mentions `<agent>/run/<id>`, which is no member of the stream, as it does for a worker. The run whose stream it was asked in is not woken.
- **The outcome goes to the run's own stream.** Each run has one, `run:<agent>/<id>`: the agent and system members, no bindings, made when first needed. Notes on waiting and results go there, never into a stream that has an outside chat. `ApprovalRouting` gets `home` for it. The text names the stream the call was about, since a turn about this one has another default target.
- **"Deny and stop"** stops the turn of the run that asked.

A run that has to ask people something in words can use the same way: `approve({ kind: "question", where, home, … })`. When to ask and what may be told is the host's.

## Scope, events and the host's side

```ts
interface TurnScope { …; run?: string }          // absent: the main run

interface Agent {
  run; engine; conversation;                     // the main run's, as now
  runs(): AgentRun[];                            // those that are open, the main one first
  openRun(id: string): Promise<AgentRun>;
  forgetRun(id: string): Promise<void>;
  runsChanged(): Promise<void>;                  // `of` or a `spec` would answer otherwise: take it now
  call(name, input, options?: { run?: string });
}
interface AgentRun {
  id: string | null; conversation: string;
  run: Run; engine: ContextEngine;
  tools(): readonly BoundTool[]; domains(): DomainInfo[];
  close(): Promise<void>;
}
```

- **Events.** What another run does comes as `{ kind: "run", run, event }`, as a worker's comes as `worker`. So an event that is not wrapped is the main run's or the agent's, as now. `opening`, `open`, `waiting`, `closed` and `failed` come this way too.
- **`activity()`** is the main run's with `runs: RunState[]` beside it; `work` and `workers` stay the agent's, and an item has `run`.
- **`answer` and `cancel`** find the run that has the request or the work.
- **`runsChanged()`** opens a run with a changed `spec` anew once its turn is over. A tool taken away is refused from then on, in the running turn too.

**Keys.** The main run's stay. Another's are its own, with the names as segments:

| | The main run | Another |
| --- | --- | --- |
| Record | `run/<agent>` | `runs/<agent>/<run>` |
| Context | `ctx/<conversation>/` | the same, with its conversation |
| Receipts | `kv/<agent>/receipts/` | `kv/<agent>/runs/<run>/receipts/` |
| A plugin's, per run | `kv/<agent>/<plugin>/` | `kv/<agent>/runs/<run>/<plugin>/` |

Not under `run/<agent>/`: there an agent's id is the whole rest of the key, so an agent named `a/b` would be run `b` of agent `a`.

## With one run, nothing changes

Without `runs`: the same keys, no view, no `data.run`, no `run` in a scope or an event, no own stream. The existing tests hold this, unchanged, from step 1 on.

**What breaks, for whom:**

| | Who has to do something |
| --- | --- |
| `AgentEvent` has a new kind, `run` | A host that lists every kind and checks that none is missing |
| `Mounts.points` is called with an argument | Nobody; one that ignores it gives every run the same mount points |
| A plugin without `runs: true` cannot be named in a `RunSpec` | The author of the plugin, once a host wants it there |
| `ctx.turn()` and `ctx.conversation` are the main run's alone | A plugin or policy used in several runs |
| `assemble(kit, spec)` | Nobody: it stays, as both halves for one conversation |

**Turning it on for an agent that has a history.** Positions are the agent's, so a new run starts with what is unread in its streams, and its first session gets their recent entries. The main run's session still holds what was said there before: a host that minds has it start a new one. A turn that was under way for a stream that is now another run's is not sent again; the entries it was given are marked unread, so they wake the right run. Turned off again, all streams are the main run's, and the keys of the others stay until deleted.

## Steps

| | Pull request | On its own |
| --- | --- | --- |
| 1 | **Take `assemble` apart**: the agent's parts and a conversation's. Receipts, skills asked for, telemetry and activity are made per conversation. No new API | No change in behaviour; every test as it is |
| 2 | **What the packages below need**: `append({ keep })`; in the run package, `due` and the shared counts | Small, additive |
| 3 | **Runs**: `runs`, the view, opening and closing, `runtimeTools` with its checks (kit, oar, pi), `TurnScope.run`, `PluginParts.run`, `points(run)`, events, activity, keys. A request that would be asked is refused for now | Usable with tools that ask nothing |
| 4 | **Approvals by run**: `asks`, `home`, the own stream, `applies` by run, grants by run | |
| 5 | **The kit's plugins by run**: crew, reminders, memory, agentPeers | Until then those without `runs: true` are the main run's only |
| 6 | **`narrowSpace`** in the memory package | Independent; can go first |
| 7 | **Grants for one mount point**: a hold may say that its "always" is for `scope.mount` alone (now the tool everywhere, or `everyTime`) | Independent; can go first |

Steps 1 and 2 can be released as they are merged. Steps 3 to 5 are one release: with 3 alone a host would have runs whose workers and reminders are not kept apart. `kit.md`, `run.md` and `stores.md` are changed with each step, and this document goes away with the last one.

**What the tests have to show**, beside each part's own: two runs with turns at the same moment, on the scripted runtime; a restart with one turn under way in each; an entry that comes while its run closes; `max` reached; and for a run with a narrow `spec`, a list of everything it can reach (tools, **the runtime's own tools the session was given**, domains, opening, recall, notes, errors), checked against what it was given. The adapter contract gets the same for `carries.tools`: a session has what was asked for, also after a resume, and a runtime that has more is not used. For Claude Code there is a script that asks the installed version, since the scripted runtime cannot show that.

## Risks

1. **The runtime's own tools are outside the call path.** So the kit refuses to open a run it cannot hold to its `runtimeTools` (above). What is left: a list that is not empty gives what those tools can reach; and what a session has is what the runtime says it has. A new version of a runtime has to be tried again as above.
2. **What is shared can carry something across.** One MCP connection is one login and one state (a "current" page, say), so a tool with state should be in one run only. Names leak too: mount points, notes and tasks in an error text. The reach test above is for these.
3. **The main run reads what others wrote elsewhere**, and can write everywhere. What it read in this turn is in `scope.read`, the trace and the calls; judging it is the host's rule, as now.
4. **One process and one session for each open run.** `max` and `idleMs` bound it; what a resume costs in time and tokens differs by runtime and is not measured yet. Step 3 should measure it before the defaults are set.
5. **Two runs can say different things in one stream.** The main run may write while the other is answering. The other is told, but a post already on its way is not held: both are one member.
6. **Several processes on one record.** Two processes that both open a run would answer twice, as two that start one agent do now. This design does not change that.
7. **Step 1 touches the kit's largest file** without a visible result. It goes alone, so that a fault found later is found there.

## Decided

1. **The main run is not told of what happens in the others.** It can read and search them. A line in its list would bring others' words into every turn of it.
2. **A run for one stream or for several is the host's to say** (`of`). Streams that share a run share what it knows.
3. **A run starts workers only when `crew` is among its `plugins`.**
4. **The main run writes into another run's stream itself, and that run is told.** Handing it an instruction would put words from the main conversation into its context.
5. **There is one level.** A worker has no runs, and a run opens none.
