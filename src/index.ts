import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { registerTools } from "./server.js";
import { logger } from "./utils/logger.js";

const server = new McpServer(
  { name: "optima", version: "0.1.0" },
);

registerTools(server);

const transport = new StdioServerTransport();

// Graceful shutdown: close DB connection, flush writes
async function shutdown(signal: string): Promise<void> {
  logger.info("server", "shutdown initiated", { signal });
  try {
    // Import lazily — connection may not exist if no tool was ever called
    const { closeDatabase } = await import("./db/connection.js");
    closeDatabase();
    logger.info("server", "database closed");
  } catch { /* DB was never opened — fine */ }
  process.exit(0);
}

process.on("SIGINT",  () => { void shutdown("SIGINT"); });
process.on("SIGTERM", () => { void shutdown("SIGTERM"); });
process.on("SIGHUP",  () => { void shutdown("SIGHUP"); });

// Prevent unhandled rejections from crashing the server
process.on("unhandledRejection", (reason) => {
  logger.error("server", "unhandled rejection", {
    reason: reason instanceof Error ? reason.message : String(reason),
    stack: reason instanceof Error ? reason.stack : undefined,
  });
  // Don't exit — the MCP server should stay alive for future tool calls
});

logger.info("server", "optima MCP server starting", { version: "0.1.0" });
await server.connect(transport);
logger.info("server", "transport connected — ready for tool calls");
