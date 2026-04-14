import type BetterSqlite3 from "better-sqlite3";

export const migration = {
  version: 1,
  description: "Initial schema — 9 tables (project_meta, file_index, entities, gotchas, rules, security_findings, task_outcomes, generation_log, schema_version)",
  up(db: BetterSqlite3.Database): void {
    db.exec(`
      CREATE TABLE IF NOT EXISTS schema_version (
        version INTEGER PRIMARY KEY,
        applied_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS project_meta (
        id INTEGER PRIMARY KEY DEFAULT 1,
        name TEXT NOT NULL,
        root_path TEXT NOT NULL,
        tech_stack TEXT NOT NULL DEFAULT '[]',
        build_command TEXT,
        test_command TEXT,
        lint_command TEXT,
        project_purpose TEXT,
        linter_detected TEXT,
        key_dependencies TEXT,
        last_full_index TEXT,
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );

      CREATE TABLE IF NOT EXISTS file_index (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        path TEXT NOT NULL UNIQUE,
        mtime_ms INTEGER NOT NULL,
        size_bytes INTEGER NOT NULL,
        language TEXT,
        hash TEXT NOT NULL,
        indexed_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE UNIQUE INDEX IF NOT EXISTS idx_file_path ON file_index(path);

      CREATE TABLE IF NOT EXISTS entities (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        file_id INTEGER NOT NULL REFERENCES file_index(id) ON DELETE CASCADE,
        name TEXT NOT NULL,
        kind TEXT NOT NULL,
        line_start INTEGER NOT NULL,
        line_end INTEGER NOT NULL,
        signature TEXT,
        exported INTEGER NOT NULL DEFAULT 0,
        description TEXT,
        created_by_session TEXT,
        last_modified_context TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_entities_file ON entities(file_id);
      CREATE INDEX IF NOT EXISTS idx_entities_name ON entities(name);

      CREATE TABLE IF NOT EXISTS gotchas (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        error_text TEXT NOT NULL,
        error_hash TEXT NOT NULL,
        resolution TEXT NOT NULL,
        root_cause TEXT,
        dependency_version TEXT,
        files TEXT NOT NULL DEFAULT '[]',
        directory TEXT,
        tags TEXT NOT NULL DEFAULT '[]',
        hit_count INTEGER NOT NULL DEFAULT 0,
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_gotchas_hash ON gotchas(error_hash);
      CREATE INDEX IF NOT EXISTS idx_gotchas_directory ON gotchas(directory);

      CREATE TABLE IF NOT EXISTS rules (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        type TEXT NOT NULL,
        content TEXT NOT NULL,
        rationale TEXT,
        directory TEXT,
        files TEXT NOT NULL DEFAULT '[]',
        tags TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL DEFAULT (datetime('now')),
        updated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_rules_type ON rules(type);
      CREATE INDEX IF NOT EXISTS idx_rules_directory ON rules(directory);

      CREATE TABLE IF NOT EXISTS security_findings (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        file_id INTEGER NOT NULL REFERENCES file_index(id) ON DELETE CASCADE,
        line INTEGER NOT NULL,
        pattern_name TEXT NOT NULL,
        severity TEXT NOT NULL DEFAULT 'high',
        snippet TEXT,
        found_at TEXT NOT NULL DEFAULT (datetime('now')),
        dismissed INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX IF NOT EXISTS idx_security_findings_file ON security_findings(file_id);
      CREATE INDEX IF NOT EXISTS idx_security_findings_pattern ON security_findings(pattern_name);

      CREATE TABLE IF NOT EXISTS task_outcomes (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        task TEXT NOT NULL,
        outcome TEXT NOT NULL,
        learnings TEXT,
        files TEXT NOT NULL DEFAULT '[]',
        directory TEXT,
        duration_hint TEXT,
        tags TEXT NOT NULL DEFAULT '[]',
        created_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
      CREATE INDEX IF NOT EXISTS idx_task_outcomes_outcome ON task_outcomes(outcome);
      CREATE INDEX IF NOT EXISTS idx_task_outcomes_directory ON task_outcomes(directory);

      CREATE TABLE IF NOT EXISTS generation_log (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        file_path TEXT NOT NULL,
        content_hash TEXT NOT NULL,
        trigger TEXT NOT NULL,
        generated_at TEXT NOT NULL DEFAULT (datetime('now'))
      );
    `);
  },
};
