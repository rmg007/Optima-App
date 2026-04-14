import Database from "better-sqlite3";
import { mkdirSync, writeFileSync, existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { runMigrations } from "./migrations.js";
import { OptimaError } from "../types.js";
import { logger } from "../utils/logger.js";

let db: Database.Database | null = null;
let projectRoot: string | null = null;

/** Returns the project root path. Resolves from cwd on first call. */
export function getProjectRoot(): string {
  if (!projectRoot) {
    projectRoot = process.cwd();
  }
  return projectRoot;
}

/** Lazily initializes the database. First call creates .optima/ and runs migrations. */
export function getDatabase(): Database.Database {
  if (db) return db;

  const root = getProjectRoot();
  const dbDir = join(root, ".optima");
  const dbPath = join(dbDir, "optima.db");

  logger.info("db", "initializing database", { dbPath });

  // Step 1: Create directory (sync acceptable — one-time cold path)
  mkdirSync(dbDir, { recursive: true });

  // Step 2: Open connection
  try {
    db = new Database(dbPath);
  } catch (error: unknown) {
    // Corruption detection
    if (error instanceof Error && /SQLITE_CORRUPT|SQLITE_NOTADB/.test(error.message)) {
      logger.warn("db", "database corruption detected — recovering by deleting and recreating", {
        dbPath,
        error: error.message,
      });
      try { unlinkSync(dbPath); } catch { /* already gone */ }
      try { unlinkSync(dbPath + "-wal"); } catch { /* already gone */ }
      try { unlinkSync(dbPath + "-shm"); } catch { /* already gone */ }
      db = new Database(dbPath);
      logger.info("db", "database recreated after corruption recovery", { dbPath });
    } else {
      logger.error("db", "failed to open database", { dbPath, error: String(error) });
      throw new OptimaError("DB_ERROR", `Failed to open database: ${String(error)}`, error);
    }
  }

  // Steps 3-4: Enable WAL and foreign keys
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  logger.debug("db", "pragmas applied", { journal_mode: "WAL", foreign_keys: true });

  // Step 5: Run migrations
  try {
    runMigrations(db);
  } catch (error) {
    logger.error("db", "migration failed", { error: String(error) });
    throw new OptimaError("SCHEMA_MIGRATION_FAILED", String(error), error);
  }

  // Prune generation_log: keep last 50 entries per file path
  const prunedLog = pruneGenerationLog(db);

  // Prune task outcomes: keep last 50 entries
  const prunedOutcomes = db.prepare(`
    DELETE FROM task_outcomes WHERE id NOT IN (
      SELECT id FROM task_outcomes ORDER BY created_at DESC LIMIT 50
    );
  `).run();

  if (prunedLog > 0 || prunedOutcomes.changes > 0) {
    logger.debug("db", "pruned old records", {
      generation_log_rows_deleted: prunedLog,
      task_outcomes_rows_deleted: prunedOutcomes.changes,
    });
  }

  // Step 6: Write .optima/.gitignore
  const innerGitignore = join(dbDir, ".gitignore");
  if (!existsSync(innerGitignore)) {
    writeFileSync(innerGitignore, "*\n");
    logger.debug("db", "created .optima/.gitignore");
  }

  logger.info("db", "database ready", { dbPath });
  return db;
}

/** Prune generation_log: keep last 50 entries per distinct file_path. Returns rows deleted. */
function pruneGenerationLog(db: Database.Database): number {
  const filePaths = db.prepare(
    "SELECT DISTINCT file_path FROM generation_log",
  ).all() as Array<{ file_path: string }>;

  const deleteStmt = db.prepare(`
    DELETE FROM generation_log
    WHERE file_path = ?
      AND id NOT IN (
        SELECT id FROM generation_log
        WHERE file_path = ?
        ORDER BY generated_at DESC
        LIMIT 50
      )
  `);

  let total = 0;
  for (const { file_path } of filePaths) {
    total += deleteStmt.run(file_path, file_path).changes;
  }
  return total;
}

/** Close the database connection (called during shutdown). */
export function closeDatabase(): void {
  if (db) {
    db.close();
    db = null;
    logger.debug("db", "connection closed");
  }
}

/** Reset connection — used in tests to get a clean state. */
export function resetConnection(): void {
  closeDatabase();
  projectRoot = null;
}
