// A small MCP server over stdio for the external-plugin tests. By its environment:
// - LOG: a file it adds a line to each time it starts;
// - GATE: while this file exists it exits at once;
// - EXTRAS: a JSON file with more tools it lists (`{ name, annotations?, … }`),
//   read at each listing; `retool` writes it and says that the list changed;
// - SHELF: a JSON file with its resources, templates and prompts
//   (`{ resources, templates, prompts }`), read at each request; `reshelve`
//   writes it and says that the lists it gives changed;
// - READS: a file it adds a line to for each resource read or prompt made.
// - PIDS: a file it adds its process id to.
// - ASKS: it has `ask`, which sends `requests` as elicitations, one after
//   the other (`at: "once"`: all at once; "after": once the call is over, to READS), and returns what each got; `waitMs`: it goes on that long after.
import {
  appendFileSync,
  existsSync,
  readFileSync,
  writeFileSync,
} from "node:fs";
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  GetPromptRequestSchema,
  ListPromptsRequestSchema,
  ListResourcesRequestSchema,
  ListResourceTemplatesRequestSchema,
  ListToolsRequestSchema,
  McpError,
  ReadResourceRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const { LOG, GATE, EXTRAS, SHELF, READS, ASKS, PIDS } = process.env;
if (LOG) appendFileSync(LOG, "start\n");
if (PIDS) appendFileSync(PIDS, `${process.pid}\n`);
if (GATE && existsSync(GATE)) process.exit(1);

const any = { type: "object", properties: {} };
const extras = (): { name: string }[] =>
  EXTRAS && existsSync(EXTRAS) ? JSON.parse(readFileSync(EXTRAS, "utf8")) : [];

const server = new Server(
  { name: "fixture", version: "0" },
  {
    capabilities: {
      tools: EXTRAS ? { listChanged: true } : {},
      ...(SHELF
        ? { resources: { listChanged: true }, prompts: { listChanged: true } }
        : {}),
    },
    ...(process.env.INSTRUCTIONS
      ? { instructions: process.env.INSTRUCTIONS }
      : {}),
  },
);

interface Shelf {
  resources?: { uri: string; name: string; text?: string; blob?: string }[];
  templates?: { uriTemplate: string; name: string }[];
  prompts?: { name: string; messages?: unknown[] }[];
}
const shelf = (): Shelf => JSON.parse(readFileSync(SHELF as string, "utf8"));
const noted = (line: string) => {
  if (READS) appendFileSync(READS, `${line}\n`);
};
if (SHELF) {
  server.setRequestHandler(ListResourcesRequestSchema, async () => ({
    resources: (shelf().resources ?? []).map(
      ({ text: _, blob: __, ...r }) => r,
    ),
  }));
  server.setRequestHandler(ListResourceTemplatesRequestSchema, async () => ({
    resourceTemplates: shelf().templates ?? [],
  }));
  server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
    const { uri } = req.params;
    noted(`read ${uri}`);
    if (uri.startsWith("made:"))
      return { contents: [{ uri, text: `made of ${uri.slice(5)}` }] };
    const r = shelf().resources?.find((x) => x.uri === uri);
    if (!r) throw new McpError(-32002, "Resource not found");
    const { name: _, ...content } = r;
    return { contents: [content as { uri: string; text: string }] };
  });
  server.setRequestHandler(ListPromptsRequestSchema, async () => ({
    prompts: (shelf().prompts ?? []).map(({ messages: _, ...p }) => p),
  }));
  server.setRequestHandler(GetPromptRequestSchema, async (req) => {
    const { name, arguments: args } = req.params;
    noted(`prompt ${name} ${JSON.stringify(args ?? {})}`);
    const p = shelf().prompts?.find((x) => x.name === name);
    if (!p) throw new McpError(-32602, `no prompt ${name}`);
    return {
      messages: (p.messages ?? [
        {
          role: "user",
          content: { type: "text", text: `${name}: ${JSON.stringify(args)}` },
        },
      ]) as never,
    };
  });
}

/** An elicitation as it is given, past the SDK's own idea of one. */
const elicit = async (params: unknown) => {
  try {
    return await server.request(
      { method: "elicitation/create", params } as never,
      { parse: (x: unknown) => x, safeParse } as never,
    );
  } catch (e) {
    return { error: e instanceof Error ? e.message : String(e) };
  }
};
const safeParse = (data: unknown) => ({ success: true, data });

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: "echo",
      description: "Returns its text, with the server's GREETING.",
      inputSchema: {
        type: "object",
        properties: { text: { type: "string" } },
        required: ["text"],
      },
      annotations: { readOnlyHint: true, openWorldHint: false },
    },
    {
      name: "drop.all",
      description: "Removes everything.",
      inputSchema: { type: "object", properties: {} },
      annotations: { destructiveHint: true },
    },
    {
      name: "broken",
      description: "Always fails.",
      inputSchema: { type: "object", properties: {} },
    },
    {
      name: "crash",
      description: "Says why on stderr, then exits.",
      inputSchema: { type: "object", properties: {} },
    },
    ...(ASKS
      ? [{ name: "ask", description: "Asks a person.", inputSchema: any }]
      : []),
    ...(SHELF
      ? [
          { name: "reshelve", description: "Other lists.", inputSchema: any },
          {
            name: "links",
            description: "Points at a resource.",
            inputSchema: any,
            annotations: { readOnlyHint: true },
          },
        ]
      : []),
    ...(EXTRAS
      ? [
          {
            name: "retool",
            description: "Lists other tools.",
            inputSchema: any,
          },
          ...extras().map((t) => ({
            description: t.name,
            inputSchema: any,
            ...t,
          })),
        ]
      : []),
  ],
}));
server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const args = (req.params.arguments ?? {}) as { text?: string };
  if (req.params.name === "echo")
    return {
      content: [
        { type: "text", text: `${process.env.GREETING ?? ""}${args.text}` },
      ],
    };
  if (req.params.name === "ask") {
    const o = req.params.arguments as {
      requests?: unknown[];
      at?: string;
      waitMs?: number;
    };
    if (o.at === "after") {
      setTimeout(async () => {
        for (const r of o.requests ?? [])
          noted(JSON.stringify(await elicit(r)));
      }, 50);
      return { content: [{ type: "text", text: "[]" }] };
    }
    const got: unknown[] = [];
    if (o.at === "once")
      got.push(...(await Promise.all((o.requests ?? []).map(elicit))));
    else for (const r of o.requests ?? []) got.push(await elicit(r));
    if (o.waitMs) await new Promise((r) => setTimeout(r, o.waitMs));
    process.stderr.write(`${JSON.stringify(got)}\n`);
    return { content: [{ type: "text", text: JSON.stringify(got) }] };
  }
  if (req.params.name === "reshelve") {
    writeFileSync(SHELF as string, JSON.stringify(req.params.arguments?.shelf));
    const now = shelf();
    if (now.resources) await server.sendResourceListChanged();
    if (now.prompts) await server.sendPromptListChanged();
    return { content: [{ type: "text", text: "reshelved" }] };
  }
  if (req.params.name === "links")
    return {
      content: [
        {
          type: "resource_link",
          uri: "file:///docs/a.md",
          name: "a",
          mimeType: "text/markdown",
        },
      ],
    };
  if (req.params.name === "retool") {
    writeFileSync(
      EXTRAS as string,
      JSON.stringify(req.params.arguments?.tools),
    );
    await server.sendToolListChanged();
    return { content: [{ type: "text", text: "listed" }] };
  }
  if (req.params.name.startsWith("hang")) return new Promise<never>(() => {});
  // The code the SDK's client gives a closed connection, said by the server.
  if (req.params.name === "refuse") throw new McpError(-32000, "not today");
  if (extras().some((t) => t.name === req.params.name))
    return { content: [{ type: "text", text: `ran ${req.params.name}` }] };
  if (req.params.name === "crash") {
    process.stderr.write("crashing now\n");
    setTimeout(() => process.exit(1), 5);
    return new Promise<never>(() => {});
  }
  if (req.params.name === "drop.all")
    return { content: [{ type: "text", text: "dropped" }] };
  return { content: [{ type: "text", text: "no such thing" }], isError: true };
});
await server.connect(new StdioServerTransport());
