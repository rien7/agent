# Data

Status: draft (2026-12-29). Built: the `@rien7/agent/data` package's `core/` (actor, query and mutation definitions, diffs, tag matching, coalescing plans, `seq` checks, net differences). Not built: `DataServer`, stores, the kit. Reviewed once against main (9170dad). Findings of that review are cited as "review N".

## Problem

A host shows an agent's state in an app of its own: what is due, who it knows, what waits on a person, what a task has done. Its pages and look are its own and hardly change. What the host needs from the agent is answers to a few questions, kept current as an app keeps its pages current from its backend, and a way for a person to change things directly. The one difference from any other app: when someone other than the agent changes something, the agent may need to hear of it too.

Today:

- Plugins keep their state where suits them: one JSON value per `kv` key (reminders are one array under one key), the inbox (asks, a crew's tasks), memory's own stores. Nothing tells a host what changed, and nothing lists or queries.
- Every kit tool is called within a turn (`TurnScope`), and tools take *who acts* from the scope's `agent` (`inboxScope` reads as `t.agent`, `agent.ts:719`; `contact_send` writes as `c.scope.agent`; memory edits as `"agent"`). A person in an app can only ask the agent, which costs a turn and may be misread.

An earlier draft gave hosts the storage itself: collections and a log of row changes. Every follower then had to read rows back, decide who may see them, make sense of deletes, and avoid loops, and each did it again. This design gives followers questions and answers instead, the way reactive backends and sync engines do.

## Terms

| Term | Meaning |
| --- | --- |
| query | a named, read-only function of a plugin: input in, a result out, for one reader (decision 2) |
| mutation | a named function of a plugin that changes its data, told who acts (decision 3) |
| actor | who a mutation acts for: the agent, a person, or a plugin's own work (decision 3) |
| tag | a name a query depends on and a write invalidates (decision 5) |
| subscription | a query with its input, kept current for one reader (decision 6) |
| watch | the agent's subscription, with a level and a reason (decision 8) |

## Decisions

1. **Plugins answer queries and run mutations. Where they keep their data stays theirs.** The mechanism is a package of its own, `@rien7/agent/data`, which knows no agent, inbox, context or run. The kit uses it (Boundaries). A plugin exposes `queries` and `mutations` beside its tools. It may keep its data in `kv`, in collections (decision 10), in the inbox, or in a store of its own. Hosts and the agent see only queries and mutations, so no plugin has to move its data to be shown, and a host never reads storage.

2. **A query is a function of its input and its reader.**

   ```ts
   query("due", {
     input: s.object({ from: s.string(), to: s.string() }),   // time comes in, never from a clock
     tags: (input) => ["reminders"],
     run: async (input, { by, read }) => ({ items: [...] }),  // items: { id, ... }[]
   })
   ```

   - **Read-only and deterministic.** A query reads the plugin's own data and nothing else, and has no clock. Anything time-relative ("due this week") takes its times as input. The same input and data give the same result.
   - **Its reader is `by`.** A query returns only what `by` may see. Visibility is decided inside the query, by the plugin that knows its data (a reminder is visible to the members of its stream), not by a filter that every follower must apply afterwards (review 5).
   - **Lists have ids.** A result is either `{ items }`, each item with a stable `id`, or a single value. Ids are what diffs are made of (decision 6).
   - **Tags** are the names it depends on (decision 5). Coarse is fine: `reminders` for every query over reminders.

3. **A mutation is told who acts, apart from whose agent it is.**

   ```ts
   mutation("cancel", {
     input: s.object({ id: s.string() }),
     callers: ["agent", "person"],
     run: async (input, { actor, changed }) => { … ; changed(["reminders"]) },
   })
   ```

   - `actor` is `{ agent: <id> }`, `{ person: <member> }` or `{ plugin: <name> }`, a type of `data`. It is what the mutation writes as author, attributes, and passes to `changed`. The scope's `agent` keeps meaning *whose data*, never *who acts*. Review 2 shows today's tools conflate the two. `@rien7/agent/tools` is not involved: it knows no agent or turn (`docs/tools.md`, "The boundary with the kit"), and a person's mutation never goes through a tool.
   - **People only where a mutation says so.** `callers` defaults to `["agent"]`. A person's call of a mutation without `"person"` is refused before it runs.
   - **A tool is the agent's form of a mutation.** `toolOf(mutation, { input? })`, in the kit, makes the kit tool, with the turn's scope as now. Anything the mutation needs from the turn (the stream a reminder is set in) becomes input that the tool fills from the scope, so the mutation itself runs without a turn. `remind` today fails without a turn stream (`plugins/reminders.ts:137`), so it gains a `stream` input.
   - **Plugins' own APIs become mutations.** `contacts().save`, `crew.stop(task, reason, { by })` and `answerAsk` already take an actor of sorts (review 13). They become mutations with `"person"` among their callers, and their object methods call the mutation.

4. **A person's mutation runs once, in order, and through the host's rule.**
   - The host calls `agent.data.mutate(name, input, { by, client, seq })`. `client` is a viewer's id (a device, a tab), and `seq` grows by one with each mutation that client sends.
   - **Once.** `data` keeps the last `seq` for each `(space, client)` (decision 10 on spaces). A `seq` at or below it returns `already` and does not run. Otherwise the mutation runs. When its writes are to collections, its `seq` is stored in the same transaction. When they go elsewhere (`kv`, the inbox), the `seq` is stored after the mutation returns, and the mutation must be idempotent on its input. A viewer that kept mutations while offline sends them in order, and sending one twice is harmless. This replaces receipts for people (review 12).
   - **Allowed.** `createAgent({ data: { allow(by, { query?, mutation? }) } })` decides whether `by` may run a query or a mutation at all. Without `allow`, nobody but the agent does.
   - **Policies.** Kit tool policies apply to tools, and so to the agent's calls, as now. A policy that declares `callers` including `"person"` also applies to people's mutations. In version 1, a hold on a person's mutation returns `held` with its reason, and the host may send it again with the person's explicit confirmation (`confirm: true`). Approvals through the inbox are not used for people: `who` belongs to `inboxApprove`, and a request without a stream is denied there (review 11).

5. **Writes say which tags they invalidate.** A mutation calls `changed(tags)` for what it changed, with its actor. A plugin's own work (a reminder firing, a task moving on) calls `ctx.changed(tags, { plugin })`. Collections call it themselves (decision 10). The inbox's own change log (`docs/inbox.md`, decision 12) is mapped to tags by the kit (`inbox:stream/<id>`), so queries over asks and tasks are kept current the same way.
   - Changes of tags are written to a short log in `data`'s store, `(rev, space, tag, actor, at)`, in the same transaction when the write is to collections. Other processes of the same agent hear them by polling, as with the inbox's `pollMs`.
   - The log only says *when to ask again*. A subscriber that missed some of it runs its queries again and loses nothing. So the log is kept for minutes, not days, and nothing pins it (review 15).

6. **A subscription is a query kept current, as diffs.**
   - `agent.data.subscribe(query, input, { by }, listener)` runs the query and sends its result. When one of its tags changes, it is run again, at most once per 300 ms and at least once every 2 s while changes keep coming, and the listener gets the difference: `{ added, changed, removed, by: actor[] }`. `removed` holds the items as they last were, so a deleted reminder is still known for what it was (review 1). `by` lists who caused it.
   - A single-value result is sent whole when it differs.
   - Diffs are made against the last result sent to that subscription, so changes in between merge on their own.
   - Re-running a query is cheap at the size of one agent's data. Tags keep it to the queries that may have changed.

7. **Hosts use `agent.data`, in the agent's process.** It is a `DataServer` of `data`, made by the kit with the agent's plugins' queries and mutations, its `allow`, and the agent's id as its space. A host or a relay without the kit can make one with `createDataServer`.

   ```ts
   agent.data.queries() / mutations()                 // names, input JSON Schemas, callers
   agent.data.query(name, input, { by })
   agent.data.subscribe(name, input, { by }, listener)
   agent.data.mutate(name, input, { by, client, seq, confirm? })
   ```

   The input schemas are there so a host can build forms from them if it wants. Pages, their look and their own state (a tab, a filter) are the host's. State that should be the same on every device is data, changed by a mutation.

8. **The agent is one more subscriber.** Its subscriptions are **watches**: `{ query, input, level, reason, until? }`, kept in `kv/<agent>/data/watch`.
   - **Reasons**, as notification systems give them:
     - `author`: set when the agent's own mutation creates something, if the mutation declares a query to watch it by (`remind` watches the reminder it set).
     - `participating`: set by a plugin when the agent takes part in something (a task it leads).
     - `manual`: set by the agent with `data_watch({ query, input, level, until? })`.

     `data_unwatch` ends one, whatever its reason. The host may deny either tool with tool policies, or allow only `quiet`.
   - **Levels:**

     | Level | Effect |
     | --- | --- |
     | `quiet` (default) | told at its next turn, in context |
     | `wake` | told at its next turn, and that turn may be started for it, as an auto wake |

   - **Told in context, once.** A context source, `data`, gives each watch's net difference since the agent was last told as a `once` block: what was added, changed and removed, who did it, and why it watches. Net means against the result the agent was last given, kept with the watch, so ten changes to one reminder read as one. The block is marked delivered by the context's ledger. `docs/context.md` already counts "changes since the last turn" as `once` content. Nothing about `quiet` watches is written into the inbox, so there are no entries to coalesce, fold, keep private or wipe (reviews 6, 10, 18).
   - **Woken by a doorbell.** When a `wake` watch has a difference that the agent has not been told of, the `data` system member writes one `event` entry into `data:<agent>`, a stream with no other members. It writes no further entry while that one is unseen. The entry says only that something changed. What changed comes in the `once` block of the turn it starts. The kit's `classify` makes `data:<agent>` `auto`: within quiet hours, the hourly cap and the loop guard, and never `person` (reviews 7, 8). The entry's kind is `event` in code, since a system message there would be classified as `person` (review 8).
   - **No loops.** A difference caused only by the agent is not told. A query a plugin marks `bookkeeping` (the journal's turns, peers' usage), whose data changes because turns run, cannot be watched at `wake` (review 9).
   - **Who sees what.** Watches run with `by` set to the agent, so the agent is told of its own data only. A person's data reaches the agent only through queries over the agent's data, which is where it already is.

9. **Data that already lives in the inbox stays there.** Asks are entries with `data.ask`, and a crew's tasks are streams with their timelines. Their plugins answer queries over the inbox (what waits on `by`; a task and its timeline), and the inbox's change log keeps them current (decision 5).

10. **Collections are a store a plugin may use, not a layer everyone must.** They are `data`'s, with the tags log and person `seq`s in the same store.
    - A doc is one row: `(space, collection, id, version, doc, updated_at)`, keyed by `(space, collection, id)`. The kit sets the space to the agent's id, so agents sharing a store (a crew's workers) never see each other's (review 4). `doc` is JSON text in SQLite and `jsonb` in Postgres.
    - **Indexes** are declared with a type (`text`, `number`, `time`) and built as expression indexes on both databases, with `COLLATE "C"` for text in Postgres and casts for numbers. Nothing is added as a generated column. An index is never dropped automatically, since two processes on different versions would drop each other's (review 14).
    - `get`, `list({ where, order, limit, cursor })` over declared indexes only, and `put` / `delete` with `ifVersion`. A write checks the collection's schema and calls `changed(["<collection>", "<collection>/<id>"])` with the writer's actor.
    - There is no public log of rows. Followers ask queries (decisions 2, 6).

11. **`data`'s store keeps its own transactions, on a connection of its own.** Collections, the tags log and person `seq`s commit together in `data`'s store, which needs nothing of the inbox's or `kv`'s. Until stores can share a connection (see "Found while reviewing"), `data`'s SQLite store opens its own connection, which may be to the same database file: SQLite locks across connections as it should. Nothing here waits for that fix.

## Boundaries

| Piece | Answers | Lives in |
| --- | --- | --- |
| Query, mutation, `actor`, tags, diffs, coalescing plans, `seq` checks | what may be asked and changed, and what changed in an answer | `data`, `core/` (pure: time and ids injected) |
| `DataServer`: register, query, subscribe, mutate, `allow` | serving queries and mutations to anyone | `data` |
| Collections, tags log, person `seq`s | indexed docs, when to ask again, once per client | `data` (`memory` store; `/sqlite`, `/pg` on the `index` ports; contracts in `/testkit`) |
| Each plugin's queries and mutations | what a plugin answers and how it is changed | each plugin, on types from `data` |
| `agent.data`, `toolOf` | the agent's `DataServer`, and tools as the agent's form of mutations | `kit` |
| Watches, the `data` context source, `data:<agent>`, `data_watch` / `data_unwatch`, the inbox's change log as tags | what the agent is told, and when it wakes for it | `kit`, through the existing interfaces of `context` (`ContextSource`, `once`), `inbox` (`postAs`, `on`) and its own `classify` |
| Pages, look, page state, identity of people, serving over the network | everything about the app | the host |

```
data ──▶ index (port types only)
kit ──▶ data, inbox, context, run      (inbox, context and run unchanged)
plugins ──▶ data (types), kit
host ──▶ kit (agent.data), or data alone (createDataServer)
```

What changes in existing packages:

| Package | Change |
| --- | --- |
| inbox, run, context, tools, index | none |
| kit | the `data` plugin (watches, the context source, the doorbell, inbox changes as tags), `agent.data`, `toolOf`; plugins' logic arranged as mutations that their tools and methods call |

- **Why a package of its own.** Queries, mutations, subscriptions and collections mean nothing about agents. Only telling the agent needs the agent's machinery, and that sits in the kit, on interfaces that exist. A host or relay can serve data without the kit, and most of `data` is tested without an inbox, a run or a model.
- **Why the call path does not change.** Tools stay as they are for the agent. A person never calls a tool: they run a mutation, which the tool also runs. So "no way around the policies" (`docs/kit.md`) stays true for the agent, and people have their own gate (`callers`, `allow`, opted-in policies).
- **Why no change feed for hosts.** A host wants answers, not rows. Giving it rows made each follower redo visibility, deletes and loops.

## Plugins

| Plugin | Data stays in | Queries | Mutations (callers) | Agent watches |
| --- | --- | --- | --- | --- |
| reminders | a collection (from one `kv` array) | `due(from, to)`, `reminder(id)` | `remind` (agent, person; `stream` input), `cancel` (agent, person) | `author` on `remind` |
| contacts | saved ones in a collection (`book`); given ones from options, as now | `list`, `contact(name)` | `save`, `forget` (person); the agent has none, as now (`docs/kit.md`) | none |
| asks / approvals | the inbox | `waiting(by)` | `answer` (person) | none: an answer already reaches the asker |
| crew | the inbox | `tasks`, `task(id)` with its timeline | `stop` (person) | `participating` on tasks it leads |
| journal | `kv`, as now, one key per turn | `turns(limit)` (bookkeeping) | none | not at `wake` |
| agent peers | `kv`, as now, `state/<peer>` | `usage` (bookkeeping; `parked` computed) | `attention` (person) | not at `wake` |
| memory | its own stores | open (Open 2) | | |

## Example

A person cancels a reminder the agent set, from a host's page:

```
agent.data.mutate("reminders.cancel", { id: "r1" }, { by: ann, client: "phone", seq: 41 })
  → allow(ann, { mutation }) · callers include "person" · seq 41 > 40
  → cancel runs as { person: ann }: r1 deleted; changed(["reminders", "reminders/r1"]); seq 41 stored, same transaction
  → Ann's laptop, subscribed to due(mon, sun): re-run → { removed: [r1 as it was], by: [ann] }
  → the agent's watch on reminder(r1), reason author, quiet: difference kept
  → its next turn, a once block: "a reminder you set (r1, '…', Friday 9:00) was cancelled by Ann"
```

Had the watch been `wake`, one `event` would have gone into `data:<agent>`, and an auto wake would start that turn.

## Migration

1. `data`: types, `core/`, `DataServer`, the memory store, then the SQLite and Postgres stores.
2. In the kit: `agent.data`, `toolOf`, the `data` plugin. Tools that write as `scope.agent` move to `actor` as they become mutations, so a person's mutation is never written as the agent.
3. Reminders move from their `kv` array to a collection: at start, insert each reminder if absent and write a done marker in the same transaction, both in `data`'s store, then delete the old key. A crash in between runs it again harmlessly. Watches start at the current tags (review 17).
4. Saved contacts move from `book` to a collection the same way. Journal and agent peers keep their `kv`.

## Found while reviewing

These hold today, apart from this design:

- A `sqliteKv.put` inside an inbox transaction that rolls back is lost, and a second store cannot begin a transaction on the inbox's connection (review 3, both reproduced). The inbox's SQLite store keeps a queue of its own around `BEGIN IMMEDIATE` (`store/sqlite.ts:81-97`), and `examples/personal-agent` gives the inbox and `kv` one connection. The fix is one transaction queue per connection, shared by every store on it, in the `index` ports. It is worth doing on its own. This design does not depend on it (decision 11).
- A due reminder in a stream with three or more non-system members is classified `never` by default, so it does not wake the agent there, though `docs/kit.md` says it does. The clock's entry mentions nobody. Mentioning the agent would fix it.

## Prior art

Named queries and mutations instead of tables, with queries re-run when what they read changes, and mutations as transactions: Convex, Zero. Queries depending on tags that mutations invalidate: RTK Query. A per-client mutation id stored with the mutation's effects, for exactly-once from clients that go offline: Replicache. Events that carry ids and what changed, with the object fetched again: Stripe's thin events. Subscriptions with reasons, set by taking part and ended by unsubscribing: GitHub notifications.

## Open

1. **The numbers** (300 ms and 2 s per subscription; the tags log kept for minutes) are guesses to be tried. They go into the kit's `defaults.ts`.
2. **Memory.** Notes have their own stores, versions and provenance (`docs/memory.md`). Whether memory answers queries over them, and which of its writes call `changed`, is open.
3. **Serving over the network.** A request handler like `serveBridge` (`fetch(request)` only) for `agent.data`, with subscriptions over server-sent events, would let hosts and relays need no code of their own. Its shape is open.
4. **Finer invalidation.** Tags are coarse by design. If re-running queries ever costs, a query could declare the ids it read, as reactive backends track read sets.
5. **Undo** of a person's mutation, from the previous doc a collection could keep.
