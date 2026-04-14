import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { GetContextInputSchema } from "./schemas.js";
import { MemorizeInputSchema } from "./schemas.js";
import { ReindexInputSchema } from "./schemas.js";
import { handleGetContext } from "./tools/get-context.js";
import { handleMemorize } from "./tools/memorize.js";
import { handleReindex } from "./tools/reindex.js";
import { OptimaError } from "./types.js";

export function registerTools(server: McpServer): void {
  server.tool(
    "optima_get_context",
    "Use before modifying any files in a directory, when encountering an error you haven't seen before, when starting work in a new area of the codebase, or when you need to understand what entities and patterns exist in a directory. Pass search_query with error text or keywords to find relevant gotchas and rules across the entire project, not just the current directory. Always call this before writing code.",
    GetContextInputSchema.shape,
    async (params) => {
      try {
        const result = await handleGetContext(params);
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        return wrapError(error);
      }
    },
  );

  server.tool(
    "optima_memorize",
    "Use after fixing any error, after discovering a rule the codebase follows, after noticing a recurring pattern, when the developer states a preference, or after completing a non-trivial task (to record the outcome and key learnings). Call immediately — do not batch or defer.",
    MemorizeInputSchema.shape,
    async (params) => {
      try {
        const result = await handleMemorize(params);
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        return wrapError(error);
      }
    },
  );

  server.tool(
    "optima_reindex",
    "Use after major refactoring, after adding or removing significant dependencies, after restructuring directories, or when optima_get_context returns stale results that don't match the current file state.",
    ReindexInputSchema.shape,
    async (params) => {
      try {
        const result = await handleReindex(params);
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        return wrapError(error);
      }
    },
  );
}

/** Wraps OptimaError (or unknown errors) into MCP error responses. */
function wrapError(error: unknown): { content: Array<{ type: "text"; text: string }>; isError: true } {
  if (error instanceof OptimaError) {
    return {
      content: [{ type: "text", text: `[${error.code}] ${error.message}` }],
      isError: true,
    };
  }
  const message = error instanceof Error ? error.message : String(error);
  return {
    content: [{ type: "text", text: `[UNKNOWN_ERROR] ${message}` }],
    isError: true,
  };
}
