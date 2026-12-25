# agent

Reusable building blocks for long-lived LLM agents. Each package is designed from first principles and stays free of any particular product, runtime or server.

| Package | What it is | Status |
| --- | --- | --- |
| [`@rien7/agent-context`](packages/agent-context) | Context management: typed blocks, delivery and budgets, references (`domain:noun/id` and short refs) | `core/{refs,tokens}` |
| [`@rien7/agent-memory`](packages/agent-memory) | Agent notes over any store (memory, SQLite, files; Center in agent-center): free-form Markdown, system-kept provenance, health and upkeep, file and tool views | `core/*`, stores, `MemorySpace`, tool view, `/fs` file view, `/testkit` |

Design notes: [docs/memory.md](docs/memory.md).

```sh
bun install
bun run check   # biome + tsc + bun test
```

## License

[MIT](LICENSE)
