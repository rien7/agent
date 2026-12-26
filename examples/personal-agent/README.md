# Example: a personal agent you text

`createPersonalAgent(…)` is about 200 lines on `@rien7/agent-kit`. It creates:

- a chat stream with the owner;
- an agent in chat mode, with the plugins `memory`, `reminders`, `crew`, `asks` (`ask_person`) and `journal` (`agent.journal`);
- the oar adapter;
- approvals asked in the chat (`inboxApprove`), answered by replying.

Options, each a line or two of wiring:

- `db`: one SQLite database for the inbox and the kit's store (runs, contexts, reminders, approvals, the journal). A restart picks up where the last process stopped: answers given meanwhile are taken, and the runtime's session is resumed or replaced.
- `files: { roots, cache, fetch }`: what the agent may send (`localFiles`) and where received files are kept (`fileCache`).
- `screen: { judge, instructions, windowMs? }`: group streams where nothing waits on the agent go to a judge (the `screen` plugin) before they cost a turn.
- `memoryStore`: notes on disk (`createFsStore`), say.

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

`test/agent.test.ts` drives it end to end over oar's `scriptedRuntime`. Four scenarios:

- the owner texts; the agent replies, starts a task and writes a memory; the worker reports done; the agent texts the result, and the memory reaches its next turn;
- a reminder wakes the agent;
- over one database: the agent asks, the process stops, the owner answers, and the next process shows the answer, wakes the agent with it and keeps the journal;
- a group message nothing waits on is judged; only the urgent one wakes the agent.
