/**
 * A stdio MCP server that is a loopback streamable HTTP one (the served
 * tools, `serveMcpTools`), for a runtime that attaches no MCP entry with a
 * credential (`OarAdapterOptions.bridge`). It reads JSON-RPC lines from
 * stdin, POSTs each to the URL with the `Authorization` the session's
 * environment gives it (`oarDefaults.adapter.bridgeEnv`), and writes the
 * server's replies to stdout, one line each. An `initialize` is answered
 * before the next line goes, so what follows has its MCP session; other
 * requests go at once, so a cancellation reaches a call that runs. What the
 * server would send unasked (`notifications/tools/list_changed`) does not
 * come through: a runtime that takes it reads the tools again at its next
 * session.
 */

import { oarDefaults } from "./defaults.ts";

export interface McpBridgeOptions {
  /** The server's URL: on a loopback address, as the served tools are. */
  url: string;
  /** The `Authorization` header to send, if any. */
  authorization?: string;
  /** What the runtime writes to the server's stdin. */
  input: AsyncIterable<string | Uint8Array>;
  /** One JSON-RPC message (or batch), without its newline. */
  write(line: string): void | Promise<void>;
  fetch?: typeof fetch;
}

const LOOPBACK = new Set(["127.0.0.1", "localhost", "[::1]"]);

/** Carries one stdio MCP client's messages to the HTTP server, until the input ends and what was sent is answered. */
export async function mcpBridge(o: McpBridgeOptions): Promise<void> {
  const url = new URL(o.url);
  if (url.protocol !== "http:" || !LOOPBACK.has(url.hostname))
    throw new Error(`mcpBridge: ${o.url} is not a loopback http URL`);
  const send = o.fetch ?? fetch;
  let session: string | null = null;
  let out: Promise<void> = Promise.resolve();
  const say = (line: string) => {
    out = out.then(() => o.write(line)).catch(() => undefined);
    return out;
  };
  const fail = (ids: readonly unknown[], message: string) =>
    Promise.all(
      ids.map((id) =>
        say(
          JSON.stringify({
            jsonrpc: "2.0",
            id,
            error: { code: -32603, message },
          }),
        ),
      ),
    );
  const post = async (body: string, ids: readonly unknown[]) => {
    try {
      const r = await send(url, {
        method: "POST",
        headers: {
          "content-type": "application/json",
          accept: "application/json, text/event-stream",
          ...(o.authorization ? { authorization: o.authorization } : {}),
          ...(session ? { "mcp-session-id": session } : {}),
        },
        body,
      });
      session = r.headers.get("mcp-session-id") ?? session;
      const text = await r.text();
      const replies = repliesOf(text, r.headers.get("content-type"));
      for (const m of replies) await say(m);
      if (replies.length === 0 && !r.ok)
        await fail(ids, `HTTP ${r.status}${text ? `: ${text}` : ""}`);
    } catch (e) {
      await fail(ids, e instanceof Error ? e.message : String(e));
    }
  };
  const running = new Set<Promise<void>>();
  for await (const line of linesOf(o.input)) {
    if (line.trim() === "") continue;
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      await say(
        JSON.stringify({
          jsonrpc: "2.0",
          id: null,
          error: { code: -32700, message: "Parse error" },
        }),
      );
      continue;
    }
    const messages = Array.isArray(parsed) ? parsed : [parsed];
    const ids = messages.flatMap((m) =>
      isRecord(m) && typeof m.method === "string" && "id" in m ? [m.id] : [],
    );
    const p = post(line, ids);
    if (messages.some((m) => isRecord(m) && m.method === "initialize")) {
      await p;
      continue;
    }
    running.add(p);
    void p.finally(() => running.delete(p));
  }
  await Promise.all(running);
  await out;
}

/**
 * `mcpBridge` on this process's stdin and stdout, with the `Authorization`
 * from `env` (default: this process's), for a host's program to run when it
 * is started as the bridge.
 */
export async function runMcpBridge(o: {
  url: string;
  env?: Readonly<Record<string, string | undefined>>;
}): Promise<void> {
  const authorization = (o.env ?? process.env)[oarDefaults.adapter.bridgeEnv];
  await mcpBridge({
    url: o.url,
    ...(authorization ? { authorization } : {}),
    input: process.stdin,
    write: (line) =>
      new Promise<void>((resolve, reject) => {
        process.stdout.write(`${line}\n`, (e) => (e ? reject(e) : resolve()));
      }),
  });
}

const isRecord = (v: unknown): v is Record<string, unknown> =>
  typeof v === "object" && v !== null && !Array.isArray(v);

/** The JSON-RPC messages of a reply, each as one line: a JSON body, or the `data` of each event of a stream. */
function repliesOf(text: string, type: string | null): string[] {
  const bodies = type?.includes("text/event-stream")
    ? text.split(/\r?\n\r?\n/).map((event) =>
        event
          .split(/\r?\n/)
          .filter((l) => l.startsWith("data:"))
          .map((l) => l.slice(5).replace(/^ /, ""))
          .join("\n"),
      )
    : [text];
  return bodies.flatMap((b) => {
    if (b.trim() === "") return [];
    try {
      const v: unknown = JSON.parse(b);
      const all = Array.isArray(v) ? v : [v];
      return all.every((m) => isRecord(m) && m.jsonrpc === "2.0")
        ? [JSON.stringify(v)]
        : [];
    } catch {
      return [];
    }
  });
}

async function* linesOf(
  input: AsyncIterable<string | Uint8Array>,
): AsyncGenerator<string> {
  const decoder = new TextDecoder();
  let rest = "";
  for await (const chunk of input) {
    rest +=
      typeof chunk === "string"
        ? chunk
        : decoder.decode(chunk, { stream: true });
    let at = rest.indexOf("\n");
    while (at >= 0) {
      yield rest.slice(0, at).replace(/\r$/, "");
      rest = rest.slice(at + 1);
      at = rest.indexOf("\n");
    }
  }
  rest += decoder.decode();
  if (rest !== "") yield rest;
}
