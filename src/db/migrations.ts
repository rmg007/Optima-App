import type BetterSqlite3 from "better-sqlite3";
import { migrations } from "./migrations/index.js";
import { OptimaError } from "../types.js";

/**
 * Runs all pending migrations in order.
 * Creates schema_version table if missing.
 * Each migration runs in a transaction and records its version on success.
 */
export function runMigrations(db: BetterSqlite3.Database): void {
  // Step 1: Create schema_version table if it doesn't exist
  db.exec(`
    CREATE TABLE IF NOT EXISTS schema_version (
      version INTEGER PRIMARY KEY,
      applied_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  // Step 2: Query current max version
  const row = db.prepare("SELECT MAX(version) as v FROM schema_version").get() as { v: number | null };
  const currentVersion = row.v ?? 0;

  // Step 3: Run pending migrations in order
  for (const migration of migrations) {
    if (migration.version <= currentVersion) continue;

    const run = db.transaction(() => {
      migration.up(db);
      db.prepare("INSERT INTO schema_version (version) VALUES (?)").run(migration.version);
    });

    try {
      run();
    } catch (error) {
      throw new OptimaError(
        "SCHEMA_MIGRATION_FAILED",
        `Migration ${migration.version} (${migration.description}) failed: ${String(error)}`,
        error,
      );
    }
  }
}
