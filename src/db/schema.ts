import { sqliteTable, text, integer, index, uniqueIndex } from "drizzle-orm/sqlite-core";
import { sql } from "drizzle-orm";

// ── Project Metadata (singleton — one row) ────────────────────────────

export const projectMeta = sqliteTable("project_meta", {
  id: integer("id").primaryKey().default(1),
  name: text("name").notNull(),
  rootPath: text("root_path").notNull(),
  techStack: text("tech_stack").notNull().default("[]"),
  buildCommand: text("build_command"),
  testCommand: text("test_command"),
  lintCommand: text("lint_command"),
  projectPurpose: text("project_purpose"),
  linterDetected: text("linter_detected"), // JSON array of strings, e.g. '["eslint","prettier"]'. See AUTHORITATIVE linter config list below. null if none detected.
  keyDependencies: text("key_dependencies"), // JSON array of {name, version, detected_from} objects. Parsed from package.json dependencies matching DEPENDENCY_MAP. null if none detected.
  lastFullIndex: text("last_full_index"),
  updatedAt: text("updated_at").notNull().default(sql`(datetime('now'))`),
});

// ── File Index ────────────────────────────────────────────────

export const fileIndex = sqliteTable("file_index", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  path: text("path").notNull().unique(),
  mtimeMs: integer("mtime_ms").notNull(),
  sizeBytes: integer("size_bytes").notNull(),
  language: text("language"),
  hash: text("hash").notNull(),
  indexedAt: text("indexed_at").notNull().default(sql`(datetime('now'))`),
}, (table) => ({
  pathIdx: uniqueIndex("idx_file_path").on(table.path),
}));

// ── Code Entities ─────────────────────────────────────────────

export const entities = sqliteTable("entities", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  fileId: integer("file_id").notNull().references(() => fileIndex.id, { onDelete: "cascade" }),
  name: text("name").notNull(),
  kind: text("kind").notNull(),
  lineStart: integer("line_start").notNull(),
  lineEnd: integer("line_end").notNull(),
  signature: text("signature"),
  exported: integer("exported", { mode: "boolean" }).notNull().default(false),
  description: text("description"),
  createdBySession: text("created_by_session"),
  lastModifiedContext: text("last_modified_context"),
}, (table) => ({
  fileIdx: index("idx_entities_file").on(table.fileId),
  nameIdx: index("idx_entities_name").on(table.name),
}));

// ── Gotcha Ledger ─────────────────────────────────────────────

export const gotchas = sqliteTable("gotchas", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  errorText: text("error_text").notNull(),
  errorHash: text("error_hash").notNull(),
  resolution: text("resolution").notNull(),
  rootCause: text("root_cause"),
  dependencyVersion: text("dependency_version"),
  files: text("files").notNull().default("[]"),
  directory: text("directory"),
  tags: text("tags").notNull().default("[]"),
  hitCount: integer("hit_count").notNull().default(0),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
  updatedAt: text("updated_at").notNull().default(sql`(datetime('now'))`),
}, (table) => ({
  hashIdx: index("idx_gotchas_hash").on(table.errorHash),
  dirIdx: index("idx_gotchas_directory").on(table.directory),
}));

// ── Rules and Patterns ────────────────────────────────────────

export const rules = sqliteTable("rules", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  type: text("type").notNull(),
  content: text("content").notNull(),
  rationale: text("rationale"),
  directory: text("directory"),
  files: text("files").notNull().default("[]"),
  tags: text("tags").notNull().default("[]"),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
  updatedAt: text("updated_at").notNull().default(sql`(datetime('now'))`),
}, (table) => ({
  typeIdx: index("idx_rules_type").on(table.type),
  dirIdx: index("idx_rules_directory").on(table.directory),
}));

// ── Task Outcomes ─────────────────────────────────────────────

export const taskOutcomes = sqliteTable("task_outcomes", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  task: text("task").notNull(),
  outcome: text("outcome").notNull(),
  learnings: text("learnings"),
  files: text("files").notNull().default("[]"),
  directory: text("directory"),
  durationHint: text("duration_hint"),
  tags: text("tags").notNull().default("[]"),
  createdAt: text("created_at").notNull().default(sql`(datetime('now'))`),
}, (table) => ({
  outcomeIdx: index("idx_task_outcomes_outcome").on(table.outcome),
  dirIdx: index("idx_task_outcomes_directory").on(table.directory),
}));

// ── Security Findings ─────────────────────────────────────────

export const securityFindings = sqliteTable("security_findings", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  fileId: integer("file_id").notNull().references(() => fileIndex.id, { onDelete: "cascade" }),
  line: integer("line").notNull(),
  patternName: text("pattern_name").notNull(),
  severity: text("severity").notNull().default("high"),
  snippet: text("snippet"),
  foundAt: text("found_at").notNull().default(sql`(datetime('now'))`),
  dismissed: integer("dismissed", { mode: "boolean" }).notNull().default(false),
}, (table) => ({
  fileIdx: index("idx_security_findings_file").on(table.fileId),
  patternIdx: index("idx_security_findings_pattern").on(table.patternName),
}));

// ── Generation Log ────────────────────────────────────────────

export const generationLog = sqliteTable("generation_log", {
  id: integer("id").primaryKey({ autoIncrement: true }),
  filePath: text("file_path").notNull(),
  contentHash: text("content_hash").notNull(),
  trigger: text("trigger").notNull(),
  generatedAt: text("generated_at").notNull().default(sql`(datetime('now'))`),
});

// ── Schema Version ────────────────────────────────────────────

export const schemaVersion = sqliteTable("schema_version", {
  version: integer("version").primaryKey(),
  appliedAt: text("applied_at").notNull().default(sql`(datetime('now'))`),
});

// ── FTS5 Full-Text Search (virtual tables — not modeled in Drizzle) ──
//
// These virtual tables enable cross-directory text search on gotchas and rules.
// Created by migration 002_fts5.ts. Queried via raw SQL (db.prepare), not Drizzle.
//
// gotchas_fts: FTS5 content-sync table mirroring gotchas(error_text, resolution, root_cause)
// rules_fts:  FTS5 content-sync table mirroring rules(content, rationale)
//
// Sync is maintained by AFTER INSERT/UPDATE/DELETE triggers created in the migration.
// Query pattern: JOIN gotchas g JOIN gotchas_fts ON gotchas_fts.rowid = g.id WHERE gotchas_fts MATCH ?
