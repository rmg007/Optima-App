import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerTools } from "./server.js";

const server = new McpServer(
  { name: "optima", version: "0.1.0" },
);

registerTools(server);

const transport = new StdioServerTransport();

// Graceful shutdown: close DB connection, flush writes
async function shutdown(): Promise<void> {
  try {
    // Import lazily — connection may not exist if no tool was ever called
    const { closeDatabase } = await import("./db/connection.js");
    closeDatabase();
  } catch { /* DB was never opened — fine */ }
  process.exit(0);
}

process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
process.on("SIGHUP", shutdown);

// Prevent unhandled rejections from crashing the server
process.on("unhandledRejection", (reason) => {
  console.error("[optima] Unhandled rejection:", reason);
  // Don't exit — the MCP server should stay alive for future tool calls
});

await server.connect(transport);
