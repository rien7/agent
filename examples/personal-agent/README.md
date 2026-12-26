# Example: a personal agent you text

`createPersonalAgent(…)` is about 110 lines on `@rien7/agent-kit`. It creates:

- a chat stream with the owner;
- an agent in chat mode, with three plugins: `memory`, `reminders` and `crew`;
- the oar adapter.

Recall, the inbox tools and the trace come with every kit agent.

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

Another shape is a different set of streams and plugins, not another package. For example, a team agent is a group stream with no `chat`.

`test/agent.test.ts` drives it end to end over oar's `scriptedRuntime`. Two scenarios:

- the owner texts; the agent replies, starts a task and writes a memory; the worker reports done; the agent texts the result, and the memory reaches its next turn;
- a reminder wakes the agent.
