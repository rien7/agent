import { expect, test } from "bun:test";
import { serveMcpTools } from "@botiverse/oar/mcp";
import { defineTool, invoke, ok, renamed, s } from "@rien7/agent-tools";
import {
  annotations,
  hostResult,
  hostTool,
  serveTools,
  toHostTools,
} from "../src/tools.ts";

test("served over oar's MCP server: list, call, refuse invalid input, change tools", async () => {
  const echo = defineTool({
    name: "echo",
    description: "Echo.",
    input: s.object({ text: s.string() }),
    effect: "read",
    run: ({ text }, ctx: { scope: { a: string } }) =>
      ok(`${ctx.scope.a}:${text}`),
  });
  const served = await serveTools({
    name: "test",
    tools: [echo],
    scope: { a: "x" },
    serve: serveMcpTools,
  });
  try {
    const { url, headers } = served.server as {
      url: string;
      headers: Record<string, string>;
    };
    let sid: string | undefined;
    const rpc = async (method: string, params?: unknown, id?: number) => {
      const r = await fetch(url, {
        method: "POST",
        headers: {
          ...headers,
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(sid ? { "mcp-session-id": sid } : {}),
        },
        body: JSON.stringify({
          jsonrpc: "2.0",
          method,
          ...(params ? { params } : {}),
          ...(id ? { id } : {}),
        }),
      });
      sid ??= r.headers.get("mcp-session-id") ?? undefined;
      const text = await r.text();
      return id
        ? JSON.parse(
            text.startsWith("{") ? text : (text.split("data: ")[1] ?? "{}"),
          )
        : null;
    };
    await rpc(
      "initialize",
      {
        protocolVersion: "2025-06-18",
        capabilities: {},
        clientInfo: { name: "t", version: "1" },
      },
      1,
    );
    await rpc("notifications/initialized");
    const list = await rpc("tools/list", {}, 2);
    expect(list.result.tools[0]).toMatchObject({
      name: "echo",
      annotations: { readOnlyHint: true },
      inputSchema: { additionalProperties: false },
    });
    expect(
      (await rpc("tools/call", { name: "echo", arguments: { text: "hi" } }, 3))
        .result,
    ).toEqual({ content: [{ type: "text", text: "x:hi" }] });
    const bad = (
      await rpc("tools/call", { name: "echo", arguments: { text: 1 } }, 4)
    ).result;
    expect(bad.isError).toBe(true);
    expect(JSON.parse(bad.content[0].text).error.code).toBe("invalid_input");
    served.setTools([]);
    expect((await rpc("tools/list", {}, 5)).result.tools).toEqual([]);
  } finally {
    await served.close();
  }
});

test("hostTool carries a bound call; image parts become MCP image content", async () => {
  const shot = defineTool({
    name: "shot",
    description: "A screenshot.",
    input: s.object({}),
    effect: "read",
    run: () =>
      ok({}, "here", [{ kind: "image", data: "AAA=", mediaType: "image/png" }]),
  });
  const calls: unknown[] = [];
  const h = hostTool(shot as never, async (input) => {
    calls.push(input);
    return invoke(shot, input, { scope: undefined });
  });
  expect(h.annotations?.readOnlyHint).toBe(true);
  const out = await h.handler({}, { signal: new AbortController().signal });
  expect(out).toEqual({
    content: [
      { type: "text", text: "here" },
      { type: "image", data: "AAA=", mimeType: "image/png" },
    ],
  });
  expect(calls).toEqual([{}]);
  expect(hostResult({ result: ok(1), text: "1" })).toBe("1");
  expect(renamed(shot, "gh_shot").name).toBe("gh_shot");
  expect(() => renamed(shot, "bad name")).toThrow("invalid tool name");
});

type Scope = { agent: string; script?: boolean };
const scope: Scope = { agent: "a1" };
const search = defineTool({
  name: "notes_search",
  title: "搜索笔记",
  description: "Search notes by words.",
  input: s.object({
    query: s.string({ min: 1 }).describe("words"),
    limit: s.integer({ min: 1, max: 50 }).optional(),
  }),
  effect: "read",
  idempotent: true,
  run: ({ query, limit }, ctx: { scope: Scope }) =>
    ok({ query, limit: limit ?? 10, agent: ctx.scope.agent }),
});

test("host tools: annotations from effects, results as text, errors as isError, no scope is denied", async () => {
  expect(annotations(search as never)).toEqual({
    title: "搜索笔记",
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  let current: Scope | null = scope;
  const [host] = toHostTools([search], { scope: () => current });
  const signal = new AbortController().signal;
  expect(await host?.handler({ query: "a" }, { signal })).toBe(
    '{"query":"a","limit":10,"agent":"a1"}',
  );
  expect(await host?.handler({}, { signal })).toMatchObject({
    isError: true,
  });
  current = null;
  expect(await host?.handler({ query: "a" }, { signal })).toMatchObject({
    isError: true,
    content: [{ type: "text", text: expect.stringContaining("denied") }],
  });
});
