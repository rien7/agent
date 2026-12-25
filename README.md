# agent

Reusable building blocks for long-lived LLM agents. Each package is designed from first principles and stays free of any particular product, runtime or server.

| Package | What it is | Status |
| --- | --- | --- |
| [`@rien7/agent-context`](packages/agent-context) | Context management: blocks with stable / turn / once delivery, window-relative budgets, packing by level (full, summary, count), runtime surface (oar binding), references (`domain:noun/id` and short refs) | `core/{blocks,budget,ledger,lifecycle,pack,render,refs,surface,tokens}`, `/oar` binding |
| [`@rien7/agent-memory`](packages/agent-memory) | Agent notes over any store (memory, SQLite, Postgres, files; Center in agent-center): free-form Markdown, system-kept provenance, health and upkeep, file and tool views | `core/*`, stores, `MemorySpace`, tool view, `/fs` file view, `/testkit` |
| [`@rien7/agent-index`](packages/agent-index) | Derived full-text search over any corpus (notes, conversations): chunks with time and attributes, in-memory, SQLite FTS5 trigram and Postgres (`/pg`, optional `pg_trgm`) backends, version-based sync | backends, `syncIndex`, `/testkit` |

Design notes: [docs/memory.md](docs/memory.md), [docs/context.md](docs/context.md).

```sh
bun install
bun run check   # biome + tsc + bun test
```

## License

[MIT](LICENSE)
