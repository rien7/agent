// A small MCP server over stdio for the external-plugin tests. By its environment:
// - LOG: a file it adds a line to each time it starts;
// - GATE: while this file exists it exits at once;
// - EXTRAS: a JSON file with more tools it lists (`{ name, annotations?, … }`),
//   read at each listing; `retool` writes it and says that the list changed.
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
  ListToolsRequestSchema,
  McpError,
} from "@modelcontextprotocol/sdk/types.js";

const { LOG, GATE, EXTRAS } = process.env;
if (LOG) appendFileSync(LOG, "start\n");
if (GATE && existsSync(GATE)) process.exit(1);

const any = { type: "object", properties: {} };
const extras = (): { name: string }[] =>
  EXTRAS && existsSync(EXTRAS) ? JSON.parse(readFileSync(EXTRAS, "utf8")) : [];

const server = new Server(
  { name: "fixture", version: "0" },
  {
    capabilities: { tools: EXTRAS ? { listChanged: true } : {} },
    ...(process.env.INSTRUCTIONS
      ? { instructions: process.env.INSTRUCTIONS }
      : {}),
  },
);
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
