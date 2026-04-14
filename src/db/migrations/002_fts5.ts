import type BetterSqlite3 from "better-sqlite3";

export const migration = {
  version: 2,
  description: "FTS5 virtual tables + sync triggers for gotchas and rules",
  up(db: BetterSqlite3.Database): void {
    db.exec(`
      -- Gotchas FTS5 (content-sync: mirrors error_text, resolution, root_cause)
      CREATE VIRTUAL TABLE IF NOT EXISTS gotchas_fts USING fts5(
        error_text, resolution, root_cause,
        content=gotchas, content_rowid=id
      );

      -- Populate FTS from existing gotchas
      INSERT INTO gotchas_fts(gotchas_fts) VALUES('rebuild');

      -- Sync triggers: keep FTS in lock-step with gotchas table
      CREATE TRIGGER IF NOT EXISTS gotchas_ai AFTER INSERT ON gotchas BEGIN
        INSERT INTO gotchas_fts(rowid, error_text, resolution, root_cause)
        VALUES (new.id, new.error_text, new.resolution, new.root_cause);
      END;

      CREATE TRIGGER IF NOT EXISTS gotchas_ad AFTER DELETE ON gotchas BEGIN
        INSERT INTO gotchas_fts(gotchas_fts, rowid, error_text, resolution, root_cause)
        VALUES ('delete', old.id, old.error_text, old.resolution, old.root_cause);
      END;

      CREATE TRIGGER IF NOT EXISTS gotchas_au AFTER UPDATE ON gotchas BEGIN
        INSERT INTO gotchas_fts(gotchas_fts, rowid, error_text, resolution, root_cause)
        VALUES ('delete', old.id, old.error_text, old.resolution, old.root_cause);
        INSERT INTO gotchas_fts(rowid, error_text, resolution, root_cause)
        VALUES (new.id, new.error_text, new.resolution, new.root_cause);
      END;

      -- Rules FTS5 (content-sync: mirrors content, rationale)
      CREATE VIRTUAL TABLE IF NOT EXISTS rules_fts USING fts5(
        content, rationale,
        content=rules, content_rowid=id
      );

      -- Populate FTS from existing rules
      INSERT INTO rules_fts(rules_fts) VALUES('rebuild');

      -- Sync triggers: keep FTS in lock-step with rules table
      CREATE TRIGGER IF NOT EXISTS rules_ai AFTER INSERT ON rules BEGIN
        INSERT INTO rules_fts(rowid, content, rationale)
        VALUES (new.id, new.content, new.rationale);
      END;

      CREATE TRIGGER IF NOT EXISTS rules_ad AFTER DELETE ON rules BEGIN
        INSERT INTO rules_fts(rules_fts, rowid, content, rationale)
        VALUES ('delete', old.id, old.content, old.rationale);
      END;

      CREATE TRIGGER IF NOT EXISTS rules_au AFTER UPDATE ON rules BEGIN
        INSERT INTO rules_fts(rules_fts, rowid, content, rationale)
        VALUES ('delete', old.id, old.content, old.rationale);
        INSERT INTO rules_fts(rowid, content, rationale)
        VALUES (new.id, new.content, new.rationale);
      END;
    `);
  },
};
