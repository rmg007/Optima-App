import type BetterSqlite3 from "better-sqlite3";

export const migration = {
  version: 3,
  description: "Add UNIQUE index on security_findings(file_id, line, pattern_name) to enable INSERT OR IGNORE deduplication",
  up(db: BetterSqlite3.Database): void {
    // Existing databases may have duplicate rows from INSERT OR IGNORE
    // running without a UNIQUE constraint. Deduplicate first: keep the
    // most recent row (highest id) for each (file_id, line, pattern_name) tuple.
    db.exec(`
      DELETE FROM security_findings
      WHERE id NOT IN (
        SELECT MAX(id)
        FROM security_findings
        GROUP BY file_id, line, pattern_name
      );
    `);

    db.exec(`
      CREATE UNIQUE INDEX IF NOT EXISTS idx_security_findings_unique
        ON security_findings(file_id, line, pattern_name);
    `);
  },
};
