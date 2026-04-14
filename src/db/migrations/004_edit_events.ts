import type BetterSqlite3 from "better-sqlite3";

export const migration = {
  version: 4,
  description:
    "Add edit_events table to record PostToolUse hook events (tool_name, file_id FK, ts_ms, session_id)",
  up(db: BetterSqlite3.Database): void {
    // edit_events stores one row per Claude Code PostToolUse callback.
    // file_id is nullable because hooks may fire for files that aren't in
    // the file_index yet (newly-created files not seen by a reindex).
    // session_id groups events from a single Claude Code session for the
    // Stop-hook reconciliation pass.
    db.exec(`
      CREATE TABLE IF NOT EXISTS edit_events (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        file_id INTEGER REFERENCES file_index(id) ON DELETE SET NULL,
        path TEXT NOT NULL,
        tool_name TEXT NOT NULL,
        ts_ms INTEGER NOT NULL,
        session_id TEXT
      );
      CREATE INDEX IF NOT EXISTS idx_edit_events_ts ON edit_events(ts_ms);
      CREATE INDEX IF NOT EXISTS idx_edit_events_path ON edit_events(path);
      CREATE INDEX IF NOT EXISTS idx_edit_events_session ON edit_events(session_id);
    `);
  },
};
