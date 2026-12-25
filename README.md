# agent

Reusable building blocks for long-lived LLM agents. Each package is designed from first principles and stays free of any particular product, runtime or server.

| Package | What it is | Status |
| --- | --- | --- |
| [`@rien7/agent-context`](packages/agent-context) | Context management: typed blocks, delivery and budgets, references (`domain:noun/id` and short refs) | `core/{refs,tokens}` |
| [`@rien7/agent-memory`](packages/agent-memory) | Agent notes: free-form Markdown, system-kept provenance, health and upkeep | `core/{lines,lineage,links,guard,catalog,budget,health,upkeep,schedule}` |
| `@rien7/agent-replica` | Local ↔ authoritative file sync as a pure state machine | planned |

Design notes: [docs/memory.md](docs/memory.md).

```sh
bun install
bun run check   # biome + tsc + bun test
```

## License

[MIT](LICENSE)
