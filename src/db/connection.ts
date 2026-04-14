import Database from "better-sqlite3";
import { mkdirSync, writeFileSync, existsSync, unlinkSync } from "node:fs";
import { join } from "node:path";
import { runMigrations } from "./migrations.js";
import { OptimaError } from "../types.js";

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

  // Step 1: Create directory (sync acceptable — one-time cold path)
  mkdirSync(dbDir, { recursive: true });

  // Step 2: Open connection
  try {
    db = new Database(dbPath);
  } catch (error: unknown) {
    // Corruption detection
    if (error instanceof Error && /SQLITE_CORRUPT|SQLITE_NOTADB/.test(error.message)) {
      try { unlinkSync(dbPath); } catch { /* already gone */ }
      try { unlinkSync(dbPath + "-wal"); } catch { /* already gone */ }
      try { unlinkSync(dbPath + "-shm"); } catch { /* already gone */ }
      db = new Database(dbPath);
    } else {
      throw new OptimaError("DB_ERROR", `Failed to open database: ${String(error)}`, error);
    }
  }

  // Steps 3-4: Enable WAL and foreign keys
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");

  // Step 5: Run migrations
  try {
    runMigrations(db);
  } catch (error) {
    throw new OptimaError("SCHEMA_MIGRATION_FAILED", String(error), error);
  }

  // Prune generation_log: keep last 50 entries per file path
  pruneGenerationLog(db);

  // Prune task outcomes: keep last 50 entries
  db.exec(`
    DELETE FROM task_outcomes WHERE id NOT IN (
      SELECT id FROM task_outcomes ORDER BY created_at DESC LIMIT 50
    );
  `);

  // Step 6: Write .optima/.gitignore
  const innerGitignore = join(dbDir, ".gitignore");
  if (!existsSync(innerGitignore)) {
    writeFileSync(innerGitignore, "*\n");
  }

  return db;
}

/** Prune generation_log: keep last 50 entries per distinct file_path. */
function pruneGenerationLog(db: Database.Database): void {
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

  for (const { file_path } of filePaths) {
    deleteStmt.run(file_path, file_path);
  }
}

/** Close the database connection (called during shutdown). */
export function closeDatabase(): void {
  if (db) {
    db.close();
    db = null;
  }
}

/** Reset connection — used in tests to get a clean state. */
export function resetConnection(): void {
  closeDatabase();
  projectRoot = null;
}
