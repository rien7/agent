# Example: a personal agent you text

`createPersonalAgent(…)` composes the packages into one agent that:

- has one chat with its owner;
- answers with as many messages as it wants (chat mode);
- remembers (`agent-memory`) and searches what was said (`context_search` over the inbox);
- sets reminders;
- hands longer work to workers (crew) while it keeps talking.

It runs on any oar runtime: tools reach the runtime over MCP when `serve` is given (`serveMcpTools` from `@botiverse/oar/mcp`).

```ts
const agent = await createPersonalAgent({
  runtime, installation, declaration,
  sessionOptions: (conversation) => ({ cwd, model }),   // "lead" or "task:<id>"
  owner: { id: "owner", name: "…" },
  serve: serveMcpTools,
})
await agent.start()
await agent.text("…")            // or ingest from a channel into agent.chat
```

`src/agent.ts` is about 320 lines of code, about 70 of them imports. Everything in it is glue:

- the chat stream;
- memory and recall;
- one oar host and context engine for the lead, one shared by the workers;
- MCP serving per conversation;
- the reminder tool, a timer that writes into the chat as a `system` member;
- `call(name, input)`, which runs a lead tool with its own scope.

`test/agent.test.ts` drives it end to end over oar's `scriptedRuntime`, with real sessions, context engines and drivers. Two scenarios:

- the owner texts, the agent replies, starts a task and writes a memory; the worker reports done; the agent texts the result, and the memory it wrote reaches its next turn;
- a reminder fires and wakes the agent.

## What composing it showed

- **Three tool scopes.** Inbox and crew tools take `{ reader, stream?, turn? }`, memory tools take `{ attribution }` and recall tools take `{ conversation }`. The host derives each from `run.scope()`.
- **MCP per conversation.** Each session's tools are served and added to that conversation's session options (`mcpServers`), and closed with its worker.
- **Reminders here are in-memory timers.** Durable ones need the host's own storage, written into the chat the same way when they fire.
- **Closing sessions is manual.** `close()` finds the sessions through `engine.session(conversation)` and closes them on the host.
