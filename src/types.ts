// ── Tool Input/Output Types ─────────────────────────────────────

export interface GetContextInput {
  path: string;
  task_type?: "bug_fix" | "feature" | "refactor" | "test" | "review";
  search_query?: string;
}

export interface SecurityFinding {
  id: number;
  file: string;
  line: number;
  pattern_name: string;
  severity: "critical" | "high" | "medium";
  snippet: string | null;  // Redacted preview — NEVER the actual secret
  dismissed: boolean;
}

export interface GetContextOutput {
  project: ProjectSummary;
  directory_context: DirectoryContext;
  gotchas: GotchaEntry[];
  architectural_rules: RuleEntry[];
  task_insights: TaskOutcomeEntry[];
  security_warnings: SecurityFinding[];
  recent_changes: string[];
  dependency_context: {
    key_dependencies: DependencyInfo[];
  };
  // Verification fields (Iron Law 3: Evidence Before Claims)
  files_reindexed: number;
  files_removed: number;
  reindex_duration_ms: number;
  is_cold_start: boolean;
}

export type MemorizeInput =
  | { type: "error_fix"; error: string; resolution: string; rootCause?: string; dependencyVersion?: string; files?: string[]; directory?: string; tags?: string[] }
  | { type: "architectural_rule"; rule: string; rationale?: string; files?: string[]; directory?: string; tags?: string[] }
  | { type: "pattern"; pattern: string; example?: string; files?: string[]; directory?: string; tags?: string[] }
  | { type: "preference"; preference: string; files?: string[]; directory?: string; tags?: string[] }
  | { type: "task_outcome"; task: string; outcome: "success" | "partial" | "abandoned"; learnings?: string; files?: string[]; directory?: string; duration_hint?: string; tags?: string[] };

export interface TaskOutcomeEntry {
  id: number;
  task: string;
  outcome: "success" | "partial" | "abandoned";
  learnings: string | null;
  files: string[];
  directory: string | null;
  duration_hint: string | null;
  created_at: string;
}

export interface MemorizeOutput {
  stored: boolean;
  memory_id: string;
  total_memories: number;
  // Verification fields (Iron Law 3: Evidence Before Claims)
  type: "error_fix" | "architectural_rule" | "pattern" | "preference" | "task_outcome";
  duplicate_of: number | null;
  hit_count_updated: boolean;
  claude_md_regenerated: boolean;
  claude_md_instruction_count: number;
  feedback_rules_written: boolean;
  duplicate_detected: boolean;
}

export interface ReindexInput {
  path?: string;
  reason?: string;
}

export interface ReindexOutput {
  files_indexed: number;
  entities_found: number;
  duration_ms: number;
  // Verification fields (Iron Law 3: Evidence Before Claims)
  total_files_scanned: number;
  total_entities_found: number;
  project_analysis_updated: boolean;
  claude_md_regenerated: boolean;
  feedback_rules_written: boolean;
}

export interface DismissWarningOutput {
  dismissed: boolean;
  finding_id: number;
  file: string;
  line: number;
  pattern_name: string;
  was_already_dismissed: boolean;
  remaining_warnings: number;
}

export interface ForgetOutput {
  deleted: boolean;
  deleted_from: string;
  memory_id: number;
  total_memories: number;
  claude_md_regenerated: boolean;
  claude_md_instruction_count: number;
}

// ── Internal Types ────────────────────────────────────────────

export interface DependencyInfo {
  name: string;           // "drizzle-orm"
  version: string;        // "^0.39.0"
  detected_from: string;  // "package.json"
}

export interface ProjectSummary {
  name: string;
  purpose: string | null;
  tech_stack: string[];
  linter_detected: string[] | null; // Parsed from JSON string in DB. null if no linters detected.
  build_command: string | null;
  test_command: string | null;
  lint_command: string | null;
}

export interface DirectoryContext {
  path: string;
  description: string;
  key_files: string[];
  entities: EntitySummary[];
}

export interface EntitySummary {
  name: string;
  kind: "function" | "class" | "interface" | "type" | "export" | "variable";
  file: string;
  line: number;
  signature: string | null;
  exported: boolean;
  description: string | null;
}

export interface GotchaEntry {
  id: number;
  error_text: string;
  resolution: string;
  root_cause: string | null;
  dependency_version: string | null;  // "drizzle-orm@^0.38.0" — dep version when gotcha was recorded
  possibly_outdated: boolean;          // COMPUTED at query time (not a DB column)
  files: string[];
  directory: string | null;
  hit_count: number;
}

export interface RuleEntry {
  id: number;
  type: "architectural_rule" | "pattern" | "preference";
  content: string;
  rationale: string | null;
  directory: string | null;
}

export interface FileState {
  path: string;
  mtimeMs: number;
  sizeBytes: number;
  hash: string;
  language: string | null;
}

// ── Error Types ───────────────────────────────────────────────

export type OptimaErrorCode =
  | "INDEX_FAILED"
  | "PARSE_FAILED"
  | "DB_ERROR"
  | "INVALID_INPUT"
  | "PATH_NOT_FOUND"
  | "GENERATION_FAILED"
  | "HASH_COLLISION"
  | "SCHEMA_MIGRATION_FAILED";

export class OptimaError extends Error {
  constructor(
    public readonly code: OptimaErrorCode,
    message: string,
    public readonly cause?: unknown,
  ) {
    super(`[${code}] ${message}`);
    this.name = "OptimaError";
  }
}
