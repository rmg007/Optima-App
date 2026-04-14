import type BetterSqlite3 from "better-sqlite3";
import { migrations } from "./migrations/index.js";
import { OptimaError } from "../types.js";
import { logger } from "../utils/logger.js";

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

  const pending = migrations.filter((m) => m.version > currentVersion);
  if (pending.length === 0) {
    logger.debug("migrations", "schema up to date", { version: currentVersion });
    return;
  }

  logger.info("migrations", "running pending migrations", {
    current_version: currentVersion,
    pending: pending.map((m) => ({ version: m.version, description: m.description })),
  });

  // Step 3: Run pending migrations in order
  for (const migration of pending) {
    const t0 = Date.now();
    const run = db.transaction(() => {
      migration.up(db);
      db.prepare("INSERT INTO schema_version (version) VALUES (?)").run(migration.version);
    });

    try {
      run();
      logger.info("migrations", "migration applied", {
        version: migration.version,
        description: migration.description,
        duration_ms: Date.now() - t0,
      });
    } catch (error) {
      logger.error("migrations", "migration failed", {
        version: migration.version,
        description: migration.description,
        error: String(error),
      });
      throw new OptimaError(
        "SCHEMA_MIGRATION_FAILED",
        `Migration ${migration.version} (${migration.description}) failed: ${String(error)}`,
        error,
      );
    }
  }
}
