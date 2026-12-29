# agent

Reusable building blocks for long-lived LLM agents. Each package is designed from first principles and stays free of any particular product, runtime or server.

```sh
npm install @rien7/agent
```

Each module below is its own workspace package in this repository (`packages/<name>`) and a subpath of the one published package: `@rien7/agent/kit`, `@rien7/agent/kit/crew`, `@rien7/agent/context/core`, and so on, all on one version. Runtime libraries (oar, pi, the MCP SDK) are optional peers: install the ones the subpaths you import need.

| Module | What it is | Subpaths |
| --- | --- | --- |
| [`@rien7/agent/kit`](packages/agent-kit) | Agents assembled from the packages without fixing their shape: a member of inbox streams with one run, plus plugins (context, tool sets with their own scope and exposure, tool and turn policies, resolvers, ownership, MCP servers and denied runtime tools, wake rules, kv, background work, observers, lifecycle) and a runtime adapter; one call path for every tool (scope, policies, one `approve` for tool holds, runtime requests and questions, events); asks and `inboxApprove` (an ask is an entry, the answer a person's reply, the decision read off the record; workers' go to the task's origin); `asyncTool`, `withPrefix`; one durable store for runs, contexts and plugins (`sqliteKv`, `pgKv`); receipts, so a resumed turn does not write twice; built-in `memory`, `crew`, `reminders`, `contacts` (who it knows on which bridges, reached by name), `agentPeers` (a budget, a rate and a note for talking to other agents) | `.`, `/agent-peers`, `/contacts`, `/crew`, `/memory`, `/reminders`, `/journal`, `/asks`, `/screen`, `/skills-fs`, `/external`, `/testkit` (`kvContract`, `skillStoreContract`), `/testing` (`scriptedAdapter`) |
| [`@rien7/agent/oar`](packages/agent-oar) | The oar runtime adapter, one adapter among others: the context host over oar sessions (`oarHost`, surface from oar declarations), the run's driver (`oarDriver`), tools served over oar's MCP (`hostTool`, `toHostTools`, `serveTools`), and the kit's `RuntimeAdapter` (`oarAdapter`). No other package depends on oar | `.` |
| [`@rien7/agent/pi`](packages/agent-pi) | The runtime adapter over pi's agent loop (`@earendil-works/pi-agent-core`), in this process: a pi `Agent` per session, the opening as the system prompt's `opening` section (a refresh replaces it in place), transcripts kept in a store so sessions resume after a restart, the kit's tools given to pi in-process (no MCP server), and the run's driver. The host supplies the model and how pi reaches it (`streamFn`) | `.` |
| [`@rien7/agent/context`](packages/agent-context) | Context management: blocks with stable / turn / once / opening delivery, window-relative budgets, packing by level (full, summary, count), runtime surface, ledger and lifecycle, sources and the engine that runs them (a recycled session opens from the same sources; no handoff step), references (`domain:noun/id` and short refs) with resolvers, and recall tools (resolve / search / read) | engine + recall (`.`), `core/{blocks,budget,card,ledger,lifecycle,pack,plan,refs,render,source,surface,tokens,trace}`, `/sources`, `/testkit`, `/testing` |
| [`@rien7/agent/memory`](packages/agent-memory) | Agent notes over any store (memory, SQLite, Postgres, files): free-form Markdown, system-kept provenance, health and upkeep, file and tool views, a context source and resolver | `core/*`, stores, `MemorySpace`, tool view, `memorySource`, `memoryResolver`, `/fs` file view, `/testkit` |
| [`@rien7/agent/run`](packages/agent-run) | One agent's loop over inbox + context + runtime: pure wake decisions (person debounce, other agents' messages apart from people's, auto caps and quiet hours, loop guard, focus), turns that commit only what the runtime took, the tools' scope, notices during a turn, turn policies (answer reminder, transient retries), stop, watchdog, recovery, background work; chat mode (texted like a contact); a crew (a lead hands tasks to workers the host starts, one level) | `.`, `/crew`, `/testkit`, `/testing` |
| [`@rien7/agent/inbox`](packages/agent-inbox) | What reaches an agent and what it says, as one record: shared streams with append-only entries (edits as entries), each reader's positions (seen / told / done), the inbox derived from them (waiting on you first), quick replies for bridges, held posts as optimistic concurrency, idempotent sync with outside chats both ways (parts, order, resume, backoff) | memory / SQLite / Postgres stores, tools, context source, archive, `/bridges`, `/testkit`, `/testing` |
| [`@rien7/agent/bridges`](packages/agent-bridges) | Bridges between the inbox and other places. `/protocol`: the bridge contract over HTTP and server-sent events, so an app or another agent is a bridge without code here: a bridge that speaks it (`protocolBridge`) and a request handler that serves it over an inbox (`serveBridge`); two agents talk by each being the other's bridge. `/telegram`, `/wechat`: a Telegram bot, and a bot in someone's WeChat with its QR sign-in, both by long polling; files, edits where there are any, and an account that can be renewed while running | `/protocol`, `/telegram`, `/wechat`, `/messenger` |
| [`@rien7/agent/tools`](packages/agent-tools) | Tool definitions independent of runtime and transport: a checked schema (built-in `s` or any Standard Schema), coded errors with retry hints, effects, budgets (chars, timeout), scope from the binding, policies with hold/ask (a deny anywhere wins), masked events, image parts, a discovery catalog (search / describe / call) | `.`, `/testkit` |
| [`@rien7/agent/judge`](packages/agent-judge) | Fixed questions (yes/no, choice, score) about some evidence, answered with probabilities by a decision model rather than a chat session: nothing guessed (a malformed or refused answer is null), evidence never taken as instructions; OpenAI Decisions and System One (TypeSafe, OpenRouter) providers with retries | `.`, `/testkit` (`judgeContract`), `/testing` (`scriptedJudge`) |
| [`@rien7/agent/telemetry`](packages/agent-telemetry) | What agents did, as facts in one stream: spans and points by trace (turns, context packing, model and tool calls, plugins' own work), content off by default (`masked`, or `full` with texts as blobs), sinks to keep and read them (`memorySink`, `kvSink`, `jsonlSink`, `/fs` `fileSink`) and to send them (`otlpSink`: OTLP/JSON with the GenAI names); the kit records into it (`KitOptions.telemetry`) | `.`, `/core` (`tree`, OTLP mapping), `/fs`, `/testkit` (`traceStoreContract`) |
| [`@rien7/agent/index`](packages/agent-index) | Derived full-text search over any corpus (notes, conversations): chunks with time and attributes, in-memory, SQLite FTS5 trigram and Postgres (`/pg`, optional `pg_trgm`) backends, version-based sync; the shared `SqlDatabase` and `PgClient` connection ports | backends, `syncIndex`, `/testkit` |
| [`@rien7/agent/data`](packages/agent-data) | Plugins' data served as queries and mutations, apart from where it is kept: the actor a mutation acts for, tags a write invalidates, diffs by item id (removed items as they last were), coalescing plans, once-per-client `seq` checks, net differences for watches; pure so far | `.`, `/core` |

Every default value, by package: [docs/defaults.md](docs/defaults.md) (generated from each package's `src/defaults.ts`).

Example: [examples/personal-agent](examples/personal-agent), a personal agent you text, on the kit (about 110 lines, tested end to end over oar). [examples/bridge-relay](examples/bridge-relay), a relay that stores and forwards for agents that are not always online.

Design notes: [docs/memory.md](docs/memory.md), [docs/context.md](docs/context.md), [docs/tools.md](docs/tools.md), [docs/inbox.md](docs/inbox.md), [docs/bridges.md](docs/bridges.md), [docs/bridge-protocol.md](docs/bridge-protocol.md), [docs/messengers.md](docs/messengers.md), [docs/run.md](docs/run.md), [docs/kit.md](docs/kit.md), [docs/judge.md](docs/judge.md), [docs/data.md](docs/data.md), [docs/telemetry.md](docs/telemetry.md).

```sh
bun install
bun run check   # biome + tsc + bun test
```

Releasing (the version, npm trusted publishing, what the published package contains): [docs/release.md](docs/release.md).

## License

[MIT](LICENSE)
