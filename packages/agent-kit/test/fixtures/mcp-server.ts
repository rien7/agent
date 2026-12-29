// A small MCP server over stdio for the external-plugin tests.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const server = new Server(
  { name: "fixture", version: "0" },
  {
    capabilities: { tools: {} },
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
