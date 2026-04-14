// File: src/schemas.ts — Zod input/output schemas for all 3 tools.

import { z } from "zod";

// ── optima_get_context ────────────────────────────────────────

export const GetContextInputSchema = z.object({
  path: z.string().min(1).describe("Directory or file path to get context for"),
  task_type: z.enum(["bug_fix", "feature", "refactor", "test", "review"]).optional()
    .describe("Optional hint about the type of task being performed"),
  search_query: z.string().max(200).optional()
    .describe("Free-text search across gotchas and rules — enables cross-directory discovery. Pass the error message when debugging, or keywords like 'authentication timeout' to find relevant gotchas outside the current directory."),
});

export const GetContextOutputSchema = z.object({
  project: z.object({
    name: z.string(),
    purpose: z.string().nullable(),
    linter_detected: z.array(z.string()).nullable(), // Parsed from JSON string in DB. null if none detected.
    tech_stack: z.array(z.string()),
    build_command: z.string().nullable(),
    test_command: z.string().nullable(),
    lint_command: z.string().nullable(),
  }),
  directory_context: z.object({
    path: z.string(),
    description: z.string(),
    key_files: z.array(z.string()),
    entities: z.array(z.object({
      name: z.string(),
      kind: z.enum(["function", "class", "interface", "type", "export", "variable"]),
      file: z.string(),
      line: z.number(),
      signature: z.string().nullable(),
      exported: z.boolean(),
      description: z.string().nullable(),
    })),
  }),
  gotchas: z.array(z.object({
    id: z.number(),
    error_text: z.string(),
    resolution: z.string(),
    root_cause: z.string().nullable(),
    dependency_version: z.string().nullable(),
    possibly_outdated: z.boolean(),  // computed: true if dependency_version differs from current project version
    files: z.array(z.string()),
    directory: z.string().nullable(),
    hit_count: z.number(),
  })),
  architectural_rules: z.array(z.object({
    id: z.number(),
    type: z.enum(["architectural_rule", "pattern", "preference"]),
    content: z.string(),
    rationale: z.string().nullable(),
    directory: z.string().nullable(),
  })),
  security_warnings: z.array(z.object({
    id: z.number(),
    file: z.string(),
    line: z.number(),
    pattern_name: z.string().describe("Type of secret detected: aws_key, private_key, generic_api_key, jwt, connection_string"),
    severity: z.enum(["critical", "high", "medium"]),
    snippet: z.string().nullable().describe("Redacted preview — NEVER the actual secret value"),
    dismissed: z.boolean(),
  })).describe("Potential secrets or credentials detected in source files during indexing"),
  task_insights: z.array(z.object({
    id: z.number(),
    task: z.string(),
    outcome: z.enum(["success", "partial", "abandoned"]),
    learnings: z.string().nullable(),
    files: z.array(z.string()),
    directory: z.string().nullable(),
    duration_hint: z.string().nullable(),
    created_at: z.string(),
  })).describe("Past task outcomes relevant to the current directory — what worked, what didn't, how long it took"),
  recent_changes: z.array(z.string()),
  dependency_context: z.object({
    key_dependencies: z.array(z.object({
      name: z.string().describe("Dependency name, e.g. 'drizzle-orm'"),
      version: z.string().describe("Version string from package.json, e.g. '^0.39.0'"),
      detected_from: z.string().describe("Source file, e.g. 'package.json'"),
    })),
  }).describe("Dependency versions for key project dependencies (matching tech stack detection dictionary)"),
  // Verification fields (for Iron Law 3: Evidence Before Claims)
  files_reindexed: z.number(),        // how many files had changed mtimes and were re-indexed
  files_removed: z.number(),          // how many deleted files were cleaned from the index
  reindex_duration_ms: z.number(),    // how long re-indexing took
  is_cold_start: z.boolean(),         // true if this was the first-ever call (full project init)
});

// ── optima_memorize ───────────────────────────────────────────

export const MemorizeInputSchema = z.object({
  type: z.enum(["error_fix", "architectural_rule", "pattern", "preference", "task_outcome"])
    .describe("The kind of knowledge being stored"),
  error: z.string().optional()
    .describe("The original error message or test failure (for error_fix)"),
  resolution: z.string().optional()
    .describe("What fixed the error (for error_fix)"),
  rootCause: z.string().max(500).optional()
    .describe("Why the error occurred — deeper explanation beyond the resolution (for error_fix, optional)"),
  dependencyVersion: z.string().max(100).optional()
    .describe("Dependency name@version active when the error occurred, e.g. 'drizzle-orm@^0.38.0' (for error_fix, optional)"),
  rule: z.string().optional()
    .describe("The rule or decision (for architectural_rule)"),
  rationale: z.string().optional()
    .describe("Why this decision was made (for architectural_rule)"),
  pattern: z.string().optional()
    .describe("The pattern description (for pattern)"),
  example: z.string().optional()
    .describe("Code example demonstrating the pattern (for pattern)"),
  preference: z.string().optional()
    .describe("Developer preference description (for preference)"),
  task: z.string().optional()
    .describe("Task description — what was attempted (for task_outcome)"),
  outcome: z.enum(["success", "partial", "abandoned"]).optional()
    .describe("How the task ended (for task_outcome)"),
  learnings: z.string().max(1000).optional()
    .describe("Key insight from the task — what worked, what didn't, what was surprising (for task_outcome)"),
  duration_hint: z.string().max(50).optional()
    .describe("Rough time estimate, e.g. '~45min' — helps future task estimation (for task_outcome)"),
  files: z.array(z.string()).optional()
    .describe("Files involved"),
  directory: z.string().optional()
    .describe("Directory scope"),
  tags: z.array(z.string()).optional()
    .describe("Freeform tags for retrieval"),
}).refine(
  (data) => {
    if (data.type === "error_fix") return !!data.error && !!data.resolution;
    if (data.type === "architectural_rule") return !!data.rule;
    if (data.type === "pattern") return !!data.pattern;
    if (data.type === "preference") return !!data.preference;
    if (data.type === "task_outcome") return !!data.task && !!data.outcome;
    return false;
  },
  { message: "Required fields missing for the specified type" },
);

export const MemorizeOutputSchema = z.object({
  stored: z.boolean(),
  memory_id: z.string().uuid(),
  total_memories: z.number(),
  // Verification fields (for Iron Law 3: Evidence Before Claims)
  type: z.enum(["error_fix", "architectural_rule", "pattern", "preference", "task_outcome"]),
  claude_md_regenerated: z.boolean(),
  claude_md_instruction_count: z.number(),
  feedback_rules_written: z.boolean(),
  duplicate_detected: z.boolean(),
  duplicate_of: z.number().nullable(),
  hit_count_updated: z.boolean(),
});

// ── optima_reindex ────────────────────────────────────────────

export const ReindexInputSchema = z.object({
  path: z.string().optional()
    .describe("Directory to reindex (default: project root)"),
  reason: z.string().optional()
    .describe("Why the reindex was requested (logged)"),
});

export const ReindexOutputSchema = z.object({
  files_indexed: z.number(),
  entities_found: z.number(),
  duration_ms: z.number(),
  // Verification fields (for Iron Law 3: Evidence Before Claims)
  total_files_scanned: z.number(),
  total_entities_found: z.number(),
  project_analysis_updated: z.boolean(),
  claude_md_regenerated: z.boolean(),
  feedback_rules_written: z.boolean(),
});

// ── optima_dismiss_warning ───────────────────────────────────

export const DismissWarningInputSchema = z.object({
  finding_id: z.number()
    .describe("The ID of the security finding to dismiss (from security_warnings in get_context output)"),
  reason: z.string().max(500).optional()
    .describe("Why this finding is being dismissed (e.g. 'test fixture', 'false positive', 'rotated')"),
});

export const DismissWarningOutputSchema = z.object({
  dismissed: z.boolean(),
  finding_id: z.number(),
  file: z.string(),
  line: z.number(),
  pattern_name: z.string(),
  was_already_dismissed: z.boolean(),
  remaining_warnings: z.number(),
});

// ── optima_forget ────────────────────────────────────────────

export const ForgetInputSchema = z.object({
  memory_id: z.number()
    .describe("The database row ID of the memory to delete (from gotchas.id, rules.id, or task_outcomes.id in get_context output)"),
  reason: z.string().max(500).optional()
    .describe("Why this memory is being removed (e.g. 'outdated', 'incorrect', 'no longer relevant')"),
});

export const ForgetOutputSchema = z.object({
  deleted: z.boolean(),
  deleted_from: z.string(),
  memory_id: z.number(),
  total_memories: z.number(),
  claude_md_regenerated: z.boolean(),
  claude_md_instruction_count: z.number(),
});
