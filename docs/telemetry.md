# Telemetry

`@rien7/agent/telemetry` records what agents did as one stream of facts: turns, what each turn's context held, model calls, tool calls (kit, MCP and the runtime's own), the context engine's decisions, and what plugins did in their own work. It does not judge any of it. Reading the data (dashboards, statistics, comparisons) is for whoever receives it.

## Decisions

1. **Facts only.** Every field is something that happened: a name, an id, an outcome, a time, a size, a count. Nothing in the package scores, flags or summarises. A host or an external backend draws conclusions.
2. **One flat stream; the tree is derived.** A span is a `begin` and an `end` with the same `span` id. A `point` is a moment, either inside a span or on its own. Every event names its `trace`. A span's `parent` is a span of the same trace, and its `links` are spans of other traces. `tree(events)` rebuilds the hierarchy. This follows Inspect AI's transcripts more than an in-memory span API, because a stream can be stored, replayed and projected (into a tree, into OTLP) later.
3. **Collection is built into the kit; sinks are the host's.** The kit maps its own events. Plugins cannot reach the context engine, the tool surface, MCP connections or the runtime's model calls, and a crew's workers would not see a plugin installed on the lead. So `KitOptions.telemetry` takes a recorder that every participant shares, spawned workers included. Where the events go is a sink the host gives.
4. **Content is a level, off by default.** `none` keeps facts only. `masked` adds masked inputs and one-line summaries. `full` adds whole texts as blobs. Fields marked `.secret()` and token-shaped strings stay masked at every level (decision 8). This follows OpenTelemetry's GenAI conventions (`NO_CONTENT` by default) rather than SDKs that record content unless told not to.
5. **Big texts by reference.** At `full`, a text goes to a `BlobStore` under its content's id (`blobId`: a 64-bit FNV-1a hash plus the length). The event carries `{ blob, chars }`. The same text is stored once: a block delivered every turn, an opening resent after a compaction. This is OTel's `*_ref` attributes and Inspect's attachments.
6. **Explicit ids, no ambient context.** Nesting comes from ids that already exist: the turn the run is in, a tool call's `parent`, the idle work running. There is no async-local current span, so nothing depends on Node APIs, and a span is never attached to the wrong parent by an unrelated await.
7. **Recording never changes what happens.** A sink that throws, a blob store that fails, or an observer that throws is ignored. Without a recorder the kit records nothing and does no work for it.
8. **Secrets are taken out in one place.** Every text of an event (names, errors, `attrs` however deep) and every blob goes through the recorder's scrub before any sink sees it, whoever recorded it: the kit, a plugin, the host. `maskTokens` always runs, and `createTelemetry({ scrub })` takes out more, such as the host's own secrets. A `scrub` that throws leaves nothing of the text. So whoever records masks nothing itself. The one thing the kit still masks is what it hashes (`inputHash`), so that a hash tells nothing of a secret. A `Telemetry` of the host's own making has to do the same. A secret of no known shape is only known by its field: `.secret()`, or `scrub`.
9. **An end that never comes is told from one still to come.** A span is ended by whoever began it. When the agent is closed, the kit ends what is open (`aborted`, with `closed`). When the process dies nobody does, and no end is made up later, since nobody knows when it was: the span reads as `abandoned`.

## The stream

```ts
type TelemetryEvent =
  | { kind: "begin"; trace; span; parent?; at; agent?; type; name; links?; attrs }
  | { kind: "end";   trace; span; at; agent?; status: "ok" | "error" | "aborted"; error?; attrs }
  | { kind: "point"; trace; id; span?; at; agent?; type; attrs }
```

`attrs` are JSON values. An end's `attrs` add to its begin's. Times are ISO.

**Errors have a shape.** An end with an `error`, and a point with an `error` in its `attrs`, get `error.shape`: the text without what differs from one time to the next (ids, numbers, paths, addresses, quoted names), so the same error can be counted (`errorShape`, `@rien7/agent/tools`). Status codes stay. One given in `attrs` is kept: a turn's is its failure's class and the shape of why.

`createTelemetry({ sinks, content?, blobs?, scrub?, now?, ids? })` is the recorder:

| Member | Does |
| --- | --- |
| `begin({ type, name, agent?, parent?, trace?, links?, attrs?, at? })` | starts a span; returns `{ trace, span }`. Without a parent it is at the top of a new trace, or of `trace` |
| `end(span, { status?, error?, attrs?, at? })` | ends it |
| `point({ type, agent?, in?, attrs?, at? })` | a moment in `in`, or on its own in a trace of its own |
| `blob(text)` | at `full` with `blobs`: keeps the text, returns `{ blob, chars }`; otherwise undefined |
| `flush()` | everything written so far is stored |

The default ids are random hex: 32 characters for traces, 16 for spans and points, as OTLP wants. `noTelemetry` records nothing. Closing an agent flushes the recorder, waiting at most `kitDefaults.telemetry.flushMs` (5 s), so a slow sink does not hold the close.

## Sinks

| Sink | What |
| --- | --- |
| `memorySink({ keep?, maxEvents?, segment? })`, `kvSink(kv, …)` | the newest `keep` traces (default 200) in a JSON key-value store: `index`, a summary per trace under `trace/<id>`, its events under `trace/<id>/<n>`, `segment` to a key (default 50). A write stores only the keys it changed, so a long trace costs what it adds, not what it holds. At most `maxEvents` per trace (default 2000): past it new spans and points are counted as `dropped`, and the ends of spans already kept are still kept, so the trace still ends. Readable: `traces({ limit?, agent? })` newest first (a summary per trace: its first span's type, name, agent, times, status, counts), `events(trace)`, `tree(trace)`. A span without an end that this sink did not see begin is `abandoned`, and so is the summary of a trace whose first span is; read through the sink the recorder writes to, since another over the same kv cannot tell what still runs. `tree(events)` alone does not know, unless told what is `running`. A second store over the same kv goes on with a trace an earlier process began |
| `jsonlSink({ write })`, `fileSink(path)` (`/fs`) | one JSON line per event, in order, batched per tick |
| `otlpSink({ send, service?, batch?, intervalMs?, onError? })` | ended spans as OTLP/JSON `ExportTraceServiceRequest`s, sent through the host's transport (POST to a collector's `/v1/traces`): when `batch` spans are ready (default 128), `intervalMs` after the first one waiting (default 5000), and on `flush`. A point inside a span becomes a span event, and a point on its own becomes a span of no duration. So does a point that comes after its span was sent, as that span's child. `onError` hears of a request that failed; it is not sent again. It sends from memory, so what waits when the process ends is lost too: for live use only |
| `otlpExport({ store, cursor, send, name?, … })` | the same spans, read from a `TraceStore` and sent at least once (below) |
| `kvBlobs(kv)`, `dirBlobs(dir)` (`/fs`) | blob stores |

### Sending at least once

`otlpExport` reads what a store holds after a cursor it keeps in a key-value store under `otlp/<name>`, as an inbox's `consume` keeps a consumer's position. It goes beside its store:

```ts
const store = kvSink(kv);
createTelemetry({
  sinks: [
    store,
    otlpExport({
      store,
      cursor: kv,
      send: async (request, { signal }) => {
        const r = await fetch(`${collector}/v1/traces`, {
          method: "POST",
          headers: { "content-type": "application/json" },
          body: JSON.stringify(request),
          signal,
        });
        await r.body?.cancel();
        return { status: r.status, retryAfter: r.headers.get("retry-after") };
      },
    }),
  ],
});
```

It looks at the store `intervalMs` after it was made (what an earlier process left goes then) and after an event was written, and on `flush`. What the collector answers decides:

| Answer | Then |
| --- | --- |
| 2xx | the cursor moves past what was sent; it is not sent again |
| 413 for several spans | they are sent again in halves, so only a span too large by itself is given up on |
| 400, 422, or 413 for one span | they will never be taken: the cursor moves past them, and they are counted in its record (`state().dropped`: `spans`, and the `last` time, status and count) and told to `onDrop` |
| anything else, a throw, no answer in `timeoutMs` (30 s) | the cursor stays. The next try is after `retryMs` (1 s), doubled with each failure in a row, or after what `Retry-After` asks if that is longer, at most `retryMaxMs` (5 min). `onError` hears of it. A `flush` in that time sends nothing, so closing an agent does not hammer a collector that is down |

The limits of it:

- The store is the buffer. A trace it lets go of (`keep`) before the collector is back is not sent, nor what it did not keep (`maxEvents`): size it for the longest outage to be covered.
- A process that ends between the collector's answer and the cursor's write sends that request again. The spans have the same trace and span ids.
- A span goes when it has ended, with the points made in it. One whose process died before its end is not sent.
- A 2xx that names rejected spans (`partialSuccess`) counts as taken, as OTLP asks: those are not to be sent again.
- One export per name at a time, over the store the recorder writes to: a second `kvSink` over the same kv, made earlier, does not see new traces.

`traceStoreContract` (`/testkit`) is what every readable sink passes.

### OTLP

Every fact is sent as `agent.<key>`. Objects and mixed arrays are sent as JSON text. The kit's main span types also carry the GenAI conventions' names. Those conventions are still in development, so only their stable core is used:

| type | span name | also |
| --- | --- | --- |
| `turn` | `invoke_agent <agent>` | `gen_ai.operation.name`, `gen_ai.agent.name`, `gen_ai.conversation.id`, `gen_ai.usage.input_tokens` / `output_tokens` |
| `model` | `chat <model>` (kind client) | `gen_ai.request.model`, `gen_ai.provider.name`, `gen_ai.response.finish_reasons`, usage |
| `tool` | `execute_tool <tool>` | `gen_ai.tool.name`, `gen_ai.tool.call.id` |
| `agent` (a sub-agent) | `invoke_agent <its kind>` | `gen_ai.operation.name`, `gen_ai.agent.name` (its kind), `gen_ai.request.model` |

An `error` or `aborted` span has status code 2 and `error.type` (the tool's outcome code, or the status).

## What the kit records

`createAgent({ telemetry })`, or any agent the kit assembles: workers get the spawner's recorder.

**A turn is a trace.** Each send of a turn is a `turn` span named by the turn's id. A resend is another span in the same trace, linked to the attempt before it. A follow-up is a trace of its own, linked to the turn it follows.

| In a turn | Type | Facts |
| --- | --- | --- |
| the turn | `turn` span | `conversation`, `run` (which of the agent's, when it is not the main one), `turn`, `reason`, `attempt`, `focus`, `parent`, `native`, `read` (the entries it was given: stream, from, to); at the end `outcome`, `failure`, `why`, `ms`, `firstOutputMs`, `posted`, `posts` (the entries it wrote: stream, seq), `unanswered`, `next`, `tokens.*`, `cost` (US dollars, where the runtime prices it); `note` from `masked` |
| a session opened or resumed for it | `context.opened`, `context.resumed` | `session`, `reason`, `warm`, `previous`, `trigger`, `plan`, `chars`, the packing (below), `failed` sources; the opening's text at `full` |
| what was sent | `context.sent` | `session`, `message`, `replayed`, `pending` (its turn has not started), `images`, `opening` (the opening went with it), `chars`, `drift.*`, `budget.turn`, `budget.used`, the packing, `failed` sources; the text at `full` |
| a waiting message's turn started; a message the model never got | `context.committed`, `context.withdrawn` | `session`, `message` |
| the decision after it | `context.decided` | `event`, `action`, `reason`, `warm`, `due`, `outcome`, `session`, `next` |
| a model call | `model` span, from when the runtime says it began | `provider`, `stop`, `ms`, `tokens.*`, `cost`, `chars`; output at `full` (only from adapters that report calls one by one: pi does, oar reports running totals only) |
| a kit tool call | `tool` span, `origin: "kit"` | `call`, `parentCall`, `effect`, `from` (who gave it), `exposure`, `title`, `inputHash`; at the end `outcome`, `retry`, `issues` (paths), `policy` (that denied or held it), `asked` (what the ask answered), `chars`, `maxChars`, `ms`, `facts.*` (the tool's own); `input`, `detail`, `summary` from `masked`; `output` at `full` |
| the runtime's own tool call | `tool` span, `origin: "runtime"` | `call`, `session`, `inputHash`, `failed`; `input` (token-masked) from `masked`. A kit tool the runtime calls by the same id is one span; one it calls under its own prefix for the name (an MCP host tool: `mcp__kit__save` for `save`, not `autosave`) is nested in it |
| the runtime's words | `text` | `chars`; the text at `full` |
| a sub-agent of the runtime's | `agent` span in the tool call that started it (else the turn), from its task's start to its end | `subagent` (its name: a child session's id, or its path in the session), `call`, `parentAgent`, `type` (its kind), `model`; at the end `state`; `title` and `summary` from `masked`. In it: its tool calls (`tool` spans, `origin: "runtime"`, `subagent`), its words (`text`), its turns' ends (`turn_ended`, a sub-agent that is a session of its own), its usage. One seen without a task ends with the turn (`aborted`); a later one under the same name links to the one before |
| each usage report | `usage` (in the sub-agent's span when its session is a sub-agent's) | `session`, what grew (`tokens.*`), and `unattributed.*`: the part no agent's own count covers, when the runtime says what the root's own part is. Where it happened, not which call it was |
| its todo list | `plan` | `steps`, `open`; the items from `masked` |
| notices, lost steers, stalls, recoveries, approvals, background tasks, errors | `notice`, `steer_dropped`, `stalled`, `recovered`, `approval`, `task`, `error` | as the run reports them (`stalled`: `quietMs`, `last`) |
| a plugin's own facts | `<plugin>.<type>` | the plugin's |

**The packing** of an opening or a send: `tokens`; `placed` (each block's `id`, `source`, `delivery`, `level`, estimated `tokens`, `hash`, `ref`, and its text as a blob at `full`); `omitted` (lowered or left out: `level` is `summary`, `count`, `deferred` or `dropped`, with `retrievable` and `ref`); `unchanged` and `already` (skipped because the context still holds them); `problems`.

**Outside turns:**

| What | Where |
| --- | --- |
| idle work (`ctx.background`) | a `background` span; what happens in it (a plugin's spans, model calls) goes there. Its end has the `state` (`ended`, `preempted`, `cancelled`), and `by` when someone cancelled it |
| the tools a session carries, on assembly and whenever they change | `tools` point: `count`, `always`, `schemaChars` (schemas and descriptions carried), and per tool `name`, `from`, `exposure`, `effect`, `schemaChars`, `descriptionChars`, `idempotent`, `external`, `dispatches` |
| a bridge that came up, went down, or has no account | `bridge.connected`, `bridge.down` (`error`), `bridge.idle` points: `bridge`. Not each try |
| an idle decision on a tick that did something, a recycle by the host | `context.decided` (with `context.opened` or `context.open_failed`) |
| recall syncs | `context.synced` (`upserted`, `removed`) in the last turn's trace; `context.sync_failed` |
| usage between turns | `usage`, on its own |
| screenings, parked streams | `screened`, `parked` |

**Tools tell their own facts.** `Tool.observe(input, result, scope)` (`@rien7/agent/tools`) returns facts about a finished call: ids, keys, counts, versions, never the content. They arrive as `ToolEvent.facts` and are recorded as `facts.<key>`. The packages' tools give them:

| Tools | Facts |
| --- | --- |
| `memory_read` / `write` / `edit` / `delete` | `key`, `version`; on failure `reason`, `current`, `violations` |
| `memory_list`, `memory_search` | `count`; `hits`, `keys` |
| `context_resolve`, `context_read` | `ref`, `found`, `paged`, `reason`; `messages` |
| `context_search` | `hits`, `scope`, `refs` |
| `domain_open`, `tools_search`, `tool_describe`, `tool_call` | `name`, `found`, `tools`, `schemas`; `hits`, `names`, `schemas`; `name`, `found` |

**Plugins** record through `ctx.telemetry`: `point(type, attrs)`, `span(type, name, attrs)` with `point` and `end`, `blob(text)`, `content`. Types are prefixed with the plugin's name. They go into the running turn, else the running idle work, else stand alone. Without a recorder these calls do nothing. The kit's own plugins:

| Plugin | Records |
| --- | --- |
| `memory` | `memory.hint` (`findings`, `keys`, `entryTokens`); an upkeep job as a `memory.upkeep` span (`trigger`, `evidence`; at the end `outcome`, `violations`, `warnings`, `retired`, `added`, `edited`, `removed`, `confirmed`, `unsourced`, `conflict`), or a `memory.upkeep` point when nothing was planned |
| `crew` | `crew.worker` (`task`, `worker`, `conversation`, `profile`, `state`: started, closed). The worker's own traces carry its agent id and `conversation` |
| `mcpPlugin`, `loadPlugin` | `<plugin>.mcp.connected` (`server`, `tools`, `ms`), `.closed`, `.idle`, `.reconnected` (`ms`), `.reconnect_failed` (`error`, `retryAt`), `.tools_changed` (`tools`), `.needs_auth` (`message`), `.logged_in`, `.logged_out`, `.needs_approval`, `.approved`, `.revoked`, `.stderr` (`chars`) |

## Where each part lives

| Package | Gives |
| --- | --- |
| `@rien7/agent/tools` | `Tool.observe`, and `ToolEvent.ended` with `retry`, `issues`, `policy`, `asked`, `maxChars`, `facts` |
| `@rien7/agent/context` | `ContextOptions.observe` and `ContextEvent`: `opened`, `open_failed`, `resumed`, `sent`, `committed`, `withdrawn`, `decided`, `compacted`, `synced`, `sync_failed`, `recorded` (the runtime's events as the trace records them) |
| `@rien7/agent/run` | the driver's optional `model` event: one model call's `model`, `provider`, `tokens`, `startedAt`, `ms`, `stop`, `error`, `output`; its optional `subagent` event (`SubagentEvent`: `started`, `ended`, `tool_started`, `tool_ended`, `text`, `model`, `turn_ended`); `usage`'s `own`, and the run's `usage` with `session` and `unattributed` |
| `@rien7/agent/oar` | `subagent` events from oar's records (`subagentEvents`): a task names its sub-agent (`childSessionId`, `childAgentPath`), its own records follow; `usage`'s `own` from oar's `tokens` beside its `total` |
| `@rien7/agent/pi` | `model` events, one per answer of the model (`modelCall`) |
| `@rien7/agent/kit` | `KitOptions.telemetry`, the mapping (`telemetry.ts`), `ctx.telemetry`, `connectMcp`'s `onEvent` (`McpEvent`) |
| `@rien7/agent/telemetry` | the events, the recorder, the sinks, `tree`, OTLP |

The packages under the kit do not depend on telemetry. Each one exposes its own events, and the kit turns them into telemetry.

## Not done

- Exact token counts per block: placed blocks carry the engine's estimate.
- What the runtime itself sends the model beyond the context (its system prompt, the transcript): that is the runtime's record. `context.sent` is what the engine sent.
- A link from a lead's turn to its workers' traces: `crew.worker` names the worker's agent and conversation, and their traces are found by those.
- A sub-agent's own tokens where the runtime does not attribute them (claude: only the turn's `unattributed`); its words where the runtime does not report them (claude's come back as the starting call's result); anything of a runtime that shows only its root (oar's `opaque` tier).
- A sub-agent span in the call that started it when that call's id is not the task's (it is then in the turn, with `call`).
