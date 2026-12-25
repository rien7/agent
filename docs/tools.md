# agent-tools

`@rien7/agent-tools`: tools an agent calls, independent of the runtime and the transport. A definition carries its schema, effect and limits. `invoke` is the one call path, and binding to a runtime (oar's `serveMcpTools` today, a stdio bridge later) only adapts that path.

## Decisions

1. **The schema is the contract, and it is checked.** Every call is validated before `run`. Unknown fields are rejected, nothing is coerced, and every issue has a path (`a.b[0]`), so the model can fix its input. Runtimes do not validate MCP calls, so this package does.
2. **Zero-dependency builder, any Standard Schema.** `s.string/number/integer/boolean/enum/array/object/unknown` with `.optional()`, `.nullable()`, `.describe()` and `.secret()`. `fromStandard(schema)` adapts zod 4, valibot or any other library that implements Standard Schema plus Standard JSON Schema. With zod, use `z.strictObject`; `z.object` drops unknown fields and its JSON omits `additionalProperties: false`.
3. **Errors have codes, not prose.** A result is `{ ok: true, value }` or `{ ok: false, error: { code, message, retry, issues?, details? } }`. The codes are `invalid_input`, `not_found`, `denied`, `held`, `conflict`, `unavailable`, `timeout`, `cancelled`, `too_large` and `internal`. `retry` (`fix_input`, `later` or `never`) tells the model what to do next and defaults from the code. A domain's own reason goes in `details.reason`. `run` may return `fail(...)` or throw `ToolFailure`; any other exception becomes `internal`.
4. **Effects, not permissions.** A tool declares its effect (`read`, `write` or `destructive`), plus `idempotent` and `external`. Policies decide from these facts, and so do the oar annotations (`readOnlyHint`, `destructiveHint` and the rest). The package hard-codes no tool names.
5. **Scope is the binding's job.** `Tool<S>` receives `ctx.scope` of type `S`, for example memory's `{ attribution }` or context's `{ conversation }`. A binding supplies the scope in one of two ways:
   - a fixed value for the session;
   - a resolver called on every call.

   A resolver that returns `null` means no turn is running, and the call is denied. Identity never comes from the model's input.
6. **Budgets are part of the definition.** Each tool has two limits:
   - `maxChars` on the text the model reads, default 24 000. Over it the call fails with `too_large` and is not truncated, so the model can ask for less.
   - `timeoutMs`, default 45 s, under the shortest common MCP client timeout.

   Cancellation follows the call's `signal`.
7. **Policies wrap calls.** A policy has an optional `before(call)` that returns allow, deny or hold, and an optional `after(call, result)`.
   - A hold goes to the binding's `ask`, which answers allow, deny or pending; pending is the `held` error.
   - The library includes `denyNames`, `onlyEffects` and `holdWhen`.
   - Dispatcher tools (`dispatches: true`, such as `tool_call`) skip `before`. The inner call goes through the policies itself, with `call.parent` set.
8. **Events with secrets masked.** `onEvent` receives `started` and `ended` (outcome, summary, chars, ms). Fields marked `.secret()` and token-shaped strings are masked as `•••`.
9. **Discovery for big tool sets.** `toolCatalog({ always, discover })` exposes the `always` tools plus three meta tools:
   - `tools_search` returns lexical hits; it scores CJK by character, and you can swap in your own ranker with `rank`;
   - `tool_describe` returns up to 3 schemas within a 24 000-character budget, and never truncates a schema;
   - `tool_call` dispatches through `ctx.invoke`.

   The model sees a few schemas instead of every one of them.
10. **A testkit every tool passes.** `toolContract` checks the definition (name, description length, an object schema with `additionalProperties: false`). It also checks that valid inputs neither fail with `internal` nor exceed `maxChars`, that invalid inputs fail with `invalid_input` and issues, and that an aborted signal gives `cancelled`.

## Binding to oar

`@rien7/agent-tools/oar` (oar is an optional peer dependency):

- `toHostTools(tools, { scope, policies?, ask?, onEvent? })` returns oar `HostTool`s.
- `serveTools({ name, tools, serve: serveMcpTools, ... })` returns `{ server, setTools, close }`.

Errors reach the model as `isError` content: `{"error":{code,message,retry,...}}`.

## Users in this repo

- `@rien7/agent-memory` `memoryTools` and `stageTools`, with scope `{ attribution }`.
- `@rien7/agent-context` `engine.tools` (`context_resolve`, `context_search`, `context_read`), with scope `{ conversation }`.
