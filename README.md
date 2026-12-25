# agent

Reusable building blocks for long-lived LLM agents. Each package is designed from first principles and stays free of any particular product, runtime or server.

| Package | What it is | Status |
| --- | --- | --- |
| [`@rien7/context`](packages/context) | Context management: typed blocks, delivery and budgets, references (`domain:noun/id` and short refs) | `core/refs` |
| [`@rien7/memory`](packages/memory) | Agent notes: free-form Markdown, system-kept provenance, health and upkeep | `core/{lines,lineage,links,guard}` |
| `@rien7/replica` | Local ↔ authoritative file sync as a pure state machine | planned |

Design notes: [docs/memory.md](docs/memory.md).

```sh
bun install
bun run check   # biome + tsc + bun test
```

## License

[MIT](LICENSE)
