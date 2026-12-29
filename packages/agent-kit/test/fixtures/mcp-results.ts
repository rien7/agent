// An MCP server over stdio whose tools answer with every kind of content.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import {
  CallToolRequestSchema,
  type CallToolResult,
  ListToolsRequestSchema,
} from "@modelcontextprotocol/sdk/types.js";

const RESULTS: Record<string, CallToolResult> = {
  structured: { content: [], structuredContent: { items: [1, 2] } },
  both: {
    content: [{ type: "text", text: "two items" }],
    structuredContent: { items: [1, 2] },
  },
  failed: { content: [], structuredContent: { code: 7 }, isError: true },
  blob: {
    content: [
      {
        type: "resource",
        resource: {
          uri: "file:///report.pdf",
          mimeType: "application/pdf",
          blob: "A".repeat(400_000),
        },
      },
    ],
  },
  mixed: {
    content: [
      {
        type: "resource",
        resource: { uri: "file:///notes.txt", text: "line one\nline two" },
      },
      {
        type: "resource_link",
        uri: "https://example.test/report.pdf",
        name: "report",
        title: "The\nreport",
        mimeType: "application/pdf",
      },
      { type: "audio", data: "AAAAAAAA", mimeType: "audio/wav" },
    ],
  },
};

const server = new Server(
  { name: "results", version: "0" },
  { capabilities: { tools: {} } },
);
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: Object.keys(RESULTS).map((name) => ({
    name,
    description: `Answers with ${name}.`,
    inputSchema: { type: "object" as const, properties: {} },
    annotations: { readOnlyHint: true },
  })),
}));
server.setRequestHandler(
  CallToolRequestSchema,
  async (req) => RESULTS[req.params.name] ?? { content: [] },
);
await server.connect(new StdioServerTransport());
