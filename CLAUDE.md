# Rules for agents working in this repository

- Read `docs/memory.md` before changing the memory package and `docs/context.md` before changing the context package.
- `src/core/**` is pure: no IO, no Node/Bun/DOM APIs beyond ECMAScript globals (`TextEncoder` is fine), no clocks or randomness — inject them. Shells that do IO live outside `core/`.
- Packages know no product, server, runtime or model. Hosts inject those through ports. No product copy, role names or scenario examples in code, prompts or docs; renderer text belongs to the host.
- Never commit real user data, notes, transcripts or screenshots. Fixtures are synthetic.
- Constraints that must hold go in code (guards, verify), not in prompt text.
- Every exported behaviour has a test next to its package (`packages/*/test`). Run `bun run check` before committing; run `bun run format` twice if the formatter is not idempotent.
- Commit only the files you changed.
