import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, rmSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import Database from "better-sqlite3";
import { runMigrations } from "../src/db/migrations.js";
import { getDatabase, closeDatabase, resetConnection } from "../src/db/connection.js";

// ── Helpers ───────────────────────────────────────────────────

function makeTempDir(): string {
  const dir = join(tmpdir(), `optima-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(dir, { recursive: true });
  return dir;
}

function openTestDb(dir: string): Database.Database {
  mkdirSync(join(dir, ".optima"), { recursive: true });
  const db = new Database(join(dir, ".optima", "optima.db"));
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  return db;
}

// ── Migration runner tests ────────────────────────────────────

describe("runMigrations", () => {
  let tmpDir: string;
  let db: Database.Database;

  beforeEach(() => {
    tmpDir = makeTempDir();
    db = openTestDb(tmpDir);
  });

  afterEach(() => {
    db.close();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("creates all 9 tables after migration 001", () => {
    runMigrations(db);

    const tables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' ORDER BY name",
    ).all() as Array<{ name: string }>;
    const tableNames = tables.map(t => t.name);

    expect(tableNames).toContain("project_meta");
    expect(tableNames).toContain("file_index");
    expect(tableNames).toContain("entities");
    expect(tableNames).toContain("gotchas");
    expect(tableNames).toContain("rules");
    expect(tableNames).toContain("security_findings");
    expect(tableNames).toContain("task_outcomes");
    expect(tableNames).toContain("generation_log");
    expect(tableNames).toContain("schema_version");
  });

  it("creates FTS5 virtual tables after migration 002", () => {
    runMigrations(db);

    const vtables = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='table' AND name LIKE '%_fts'",
    ).all() as Array<{ name: string }>;
    const names = vtables.map(t => t.name);

    expect(names).toContain("gotchas_fts");
    expect(names).toContain("rules_fts");
  });

  it("creates FTS5 sync triggers for gotchas", () => {
    runMigrations(db);

    const triggers = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'gotchas_%'",
    ).all() as Array<{ name: string }>;
    const names = triggers.map(t => t.name);

    expect(names).toContain("gotchas_ai");
    expect(names).toContain("gotchas_ad");
    expect(names).toContain("gotchas_au");
  });

  it("creates FTS5 sync triggers for rules", () => {
    runMigrations(db);

    const triggers = db.prepare(
      "SELECT name FROM sqlite_master WHERE type='trigger' AND name LIKE 'rules_%'",
    ).all() as Array<{ name: string }>;
    const names = triggers.map(t => t.name);

    expect(names).toContain("rules_ai");
    expect(names).toContain("rules_ad");
    expect(names).toContain("rules_au");
  });

  it("records migration versions in schema_version", () => {
    runMigrations(db);

    const versions = db.prepare(
      "SELECT version FROM schema_version ORDER BY version",
    ).all() as Array<{ version: number }>;

    expect(versions.map(v => v.version)).toEqual([1, 2, 3, 4]);
  });

  it("is idempotent — running twice does not fail", () => {
    runMigrations(db);
    expect(() => runMigrations(db)).not.toThrow();
  });

  it("skips already-applied migrations", () => {
    runMigrations(db);
    const count1 = (db.prepare("SELECT COUNT(*) as c FROM schema_version").get() as { c: number }).c;
    runMigrations(db);
    const count2 = (db.prepare("SELECT COUNT(*) as c FROM schema_version").get() as { c: number }).c;
    expect(count1).toBe(count2);
  });

  it("FTS5 insert trigger syncs to gotchas_fts", () => {
    runMigrations(db);

    db.prepare(`
      INSERT INTO gotchas (error_text, error_hash, resolution)
      VALUES ('rate limit exceeded', 'hash1', 'add retry logic')
    `).run();

    const results = db.prepare(
      "SELECT rowid FROM gotchas_fts WHERE gotchas_fts MATCH 'rate limit'",
    ).all() as Array<{ rowid: number }>;

    expect(results.length).toBe(1);
  });

  it("FTS5 delete trigger removes from gotchas_fts", () => {
    runMigrations(db);

    db.prepare(`
      INSERT INTO gotchas (error_text, error_hash, resolution)
      VALUES ('connection timeout', 'hash2', 'increase timeout')
    `).run();
    db.prepare("DELETE FROM gotchas WHERE error_hash = 'hash2'").run();

    const results = db.prepare(
      "SELECT rowid FROM gotchas_fts WHERE gotchas_fts MATCH 'connection timeout'",
    ).all();

    expect(results.length).toBe(0);
  });

  it("FTS5 update trigger syncs changes to gotchas_fts", () => {
    runMigrations(db);

    db.prepare(`
      INSERT INTO gotchas (error_text, error_hash, resolution)
      VALUES ('unique phrase alpha', 'hash3', 'old resolution')
    `).run();
    const id = (db.prepare("SELECT id FROM gotchas WHERE error_hash = 'hash3'").get() as { id: number }).id;
    db.prepare(`
      UPDATE gotchas SET error_text = 'unique phrase beta' WHERE error_hash = 'hash3'
    `).run();

    // The new text should be findable via the updated rowid
    const newResults = db.prepare(
      "SELECT rowid FROM gotchas_fts WHERE gotchas_fts MATCH 'beta' AND rowid = ?",
    ).all(id) as Array<{ rowid: number }>;
    expect(newResults.length).toBe(1);
  });

  it("rules FTS5 trigger syncs insert", () => {
    runMigrations(db);

    db.prepare(`
      INSERT INTO rules (type, content) VALUES ('architectural_rule', 'All routes go through gateway')
    `).run();

    const results = db.prepare(
      "SELECT rowid FROM rules_fts WHERE rules_fts MATCH 'gateway'",
    ).all();
    expect(results.length).toBe(1);
  });

  it("cascades delete from file_index to entities", () => {
    runMigrations(db);

    db.prepare(`
      INSERT INTO file_index (path, mtime_ms, size_bytes, hash)
      VALUES ('src/foo.ts', 1000, 200, 'abc123')
    `).run();
    const fileId = (db.prepare("SELECT id FROM file_index WHERE path = 'src/foo.ts'").get() as { id: number }).id;

    db.prepare(`
      INSERT INTO entities (file_id, name, kind, line_start, line_end, exported)
      VALUES (?, 'foo', 'function', 1, 10, 1)
    `).run(fileId);

    db.prepare("DELETE FROM file_index WHERE id = ?").run(fileId);

    const entity = db.prepare("SELECT * FROM entities WHERE file_id = ?").get(fileId);
    expect(entity).toBeUndefined();
  });
});

// ── getDatabase tests ─────────────────────────────────────────

describe("getDatabase", () => {
  let tmpDir: string;
  const origCwd = process.cwd();

  beforeEach(() => {
    tmpDir = makeTempDir();
    resetConnection();
    process.chdir(tmpDir);
  });

  afterEach(() => {
    process.chdir(origCwd);
    resetConnection();
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("creates .optima directory on first call", () => {
    getDatabase();
    expect(existsSync(join(tmpDir, ".optima"))).toBe(true);
  });

  it("creates .optima/.gitignore on first call", () => {
    getDatabase();
    expect(existsSync(join(tmpDir, ".optima", ".gitignore"))).toBe(true);
  });

  it("returns the same instance on subsequent calls", () => {
    const db1 = getDatabase();
    const db2 = getDatabase();
    expect(db1).toBe(db2);
  });

  it("WAL mode is enabled", () => {
    const db = getDatabase();
    const result = db.pragma("journal_mode") as Array<{ journal_mode: string }>;
    expect(result[0]?.journal_mode).toBe("wal");
  });

  it("foreign keys are enabled", () => {
    const db = getDatabase();
    const result = db.pragma("foreign_keys") as Array<{ foreign_keys: number }>;
    expect(result[0]?.foreign_keys).toBe(1);
  });

  it("all migrations are applied", () => {
    const db = getDatabase();
    const versions = db.prepare(
      "SELECT version FROM schema_version ORDER BY version",
    ).all() as Array<{ version: number }>;
    expect(versions.map(v => v.version)).toEqual([1, 2, 3, 4]);
  });
});
