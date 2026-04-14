import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { GetContextInputSchema, MemorizeInputSchema, ReindexInputSchema, DismissWarningInputSchema, ForgetInputSchema } from "./schemas.js";
import { handleGetContext } from "./tools/get-context.js";
import { handleMemorize } from "./tools/memorize.js";
import { handleReindex } from "./tools/reindex.js";
import { handleDismissWarning } from "./tools/dismiss-warning.js";
import { handleForget } from "./tools/forget.js";
import { OptimaError } from "./types.js";
import { logger } from "./utils/logger.js";

export function registerTools(server: McpServer): void {
  server.tool(
    "optima_get_context",
    "Use before modifying any files in a directory, when encountering an error you haven't seen before, when starting work in a new area of the codebase, or when you need to understand what entities and patterns exist in a directory. Pass search_query with error text or keywords to find relevant gotchas and rules across the entire project, not just the current directory. Always call this before writing code.",
    GetContextInputSchema.shape,
    async (params) => {
      const t0 = Date.now();
      logger.info("tool", "optima_get_context called", {
        path: (params as { path?: unknown }).path,
        search_query: (params as { search_query?: unknown }).search_query,
      });
      try {
        const result = await handleGetContext(params);
        logger.info("tool", "optima_get_context completed", {
          path: (params as { path?: unknown }).path,
          is_cold_start: result.is_cold_start,
          files_reindexed: result.files_reindexed,
          files_removed: result.files_removed,
          gotchas: result.gotchas.length,
          architectural_rules: result.architectural_rules.length,
          security_warnings: result.security_warnings.length,
          entities: result.directory_context.entities.length,
          duration_ms: Date.now() - t0,
        });
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        logger.error("tool", "optima_get_context failed", {
          path: (params as { path?: unknown }).path,
          error: error instanceof Error ? error.message : String(error),
          code: error instanceof OptimaError ? error.code : undefined,
          duration_ms: Date.now() - t0,
        });
        return wrapError(error);
      }
    },
  );

  server.tool(
    "optima_memorize",
    "Use after fixing any error, after discovering a rule the codebase follows, after noticing a recurring pattern, when the developer states a preference, or after completing a non-trivial task (to record the outcome and key learnings). Call immediately — do not batch or defer.",
    MemorizeInputSchema.shape,
    async (params) => {
      const t0 = Date.now();
      logger.info("tool", "optima_memorize called", {
        type: (params as { type?: unknown }).type,
        directory: (params as { directory?: unknown }).directory,
      });
      try {
        const result = await handleMemorize(params);
        logger.info("tool", "optima_memorize completed", {
          type: result.type,
          stored: result.stored,
          duplicate_detected: result.duplicate_detected,
          hit_count_updated: result.hit_count_updated,
          total_memories: result.total_memories,
          claude_md_regenerated: result.claude_md_regenerated,
          duration_ms: Date.now() - t0,
        });
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        logger.error("tool", "optima_memorize failed", {
          type: (params as { type?: unknown }).type,
          error: error instanceof Error ? error.message : String(error),
          code: error instanceof OptimaError ? error.code : undefined,
          duration_ms: Date.now() - t0,
        });
        return wrapError(error);
      }
    },
  );

  server.tool(
    "optima_reindex",
    "Use after major refactoring, after adding or removing significant dependencies, after restructuring directories, or when optima_get_context returns stale results that don't match the current file state.",
    ReindexInputSchema.shape,
    async (params) => {
      const t0 = Date.now();
      logger.info("tool", "optima_reindex called", {
        path: (params as { path?: unknown }).path,
      });
      try {
        const result = await handleReindex(params);
        logger.info("tool", "optima_reindex completed", {
          path: (params as { path?: unknown }).path,
          files_indexed: result.files_indexed,
          entities_found: result.entities_found,
          project_analysis_updated: result.project_analysis_updated,
          claude_md_regenerated: result.claude_md_regenerated,
          duration_ms: Date.now() - t0,
        });
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        logger.error("tool", "optima_reindex failed", {
          path: (params as { path?: unknown }).path,
          error: error instanceof Error ? error.message : String(error),
          code: error instanceof OptimaError ? error.code : undefined,
          duration_ms: Date.now() - t0,
        });
        return wrapError(error);
      }
    },
  );

  server.tool(
    "optima_dismiss_warning",
    "Use to dismiss a security finding that is a false positive, test fixture, or already-rotated secret. Pass the finding_id from the security_warnings array in get_context output.",
    DismissWarningInputSchema.shape,
    async (params) => {
      const t0 = Date.now();
      logger.info("tool", "optima_dismiss_warning called", {
        finding_id: (params as { finding_id?: unknown }).finding_id,
        reason: (params as { reason?: unknown }).reason,
      });
      try {
        const result = await handleDismissWarning(params);
        logger.info("tool", "optima_dismiss_warning completed", {
          finding_id: result.finding_id,
          file: result.file,
          pattern_name: result.pattern_name,
          dismissed: result.dismissed,
          was_already_dismissed: result.was_already_dismissed,
          remaining_warnings: result.remaining_warnings,
          duration_ms: Date.now() - t0,
        });
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        logger.error("tool", "optima_dismiss_warning failed", {
          finding_id: (params as { finding_id?: unknown }).finding_id,
          error: error instanceof Error ? error.message : String(error),
          code: error instanceof OptimaError ? error.code : undefined,
          duration_ms: Date.now() - t0,
        });
        return wrapError(error);
      }
    },
  );

  server.tool(
    "optima_forget",
    "Use to remove a stale, incorrect, or outdated memory (gotcha, rule, or task outcome). Pass the numeric id from the gotchas, architectural_rules, or task_insights arrays in get_context output. Triggers CLAUDE.md regeneration.",
    ForgetInputSchema.shape,
    async (params) => {
      const t0 = Date.now();
      logger.info("tool", "optima_forget called", {
        memory_id: (params as { memory_id?: unknown }).memory_id,
        reason: (params as { reason?: unknown }).reason,
      });
      try {
        const result = await handleForget(params);
        logger.info("tool", "optima_forget completed", {
          memory_id: result.memory_id,
          deleted_from: result.deleted_from,
          total_memories: result.total_memories,
          claude_md_regenerated: result.claude_md_regenerated,
          duration_ms: Date.now() - t0,
        });
        return { content: [{ type: "text", text: JSON.stringify(result) }] };
      } catch (error) {
        logger.error("tool", "optima_forget failed", {
          memory_id: (params as { memory_id?: unknown }).memory_id,
          error: error instanceof Error ? error.message : String(error),
          code: error instanceof OptimaError ? error.code : undefined,
          duration_ms: Date.now() - t0,
        });
        return wrapError(error);
      }
    },
  );

  logger.info("server", "tools registered", {
    tools: ["optima_get_context", "optima_memorize", "optima_reindex", "optima_dismiss_warning", "optima_forget"],
  });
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
