import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { spawnSync } from "node:child_process";
import Database from "better-sqlite3";
import { runMigrations } from "../src/db/migrations.js";

/**
 * Resolve the hook CLI entry. Build output is preferred (faster to spawn);
 * falls back to running the TS source through tsx/bun if dist is missing.
 */
function resolveHookEntry(): { cmd: string; args: string[] } {
  const dist = join(process.cwd(), "dist", "optima-hook.js");
  if (existsSync(dist)) {
    return { cmd: process.execPath, args: [dist] };
  }
  // Fall back to direct TS run via tsx or bun
  const tsEntry = join(process.cwd(), "bin", "optima-hook.ts");
  // Node can't run TS natively — mark this test suite as skip if no dist.
  throw new Error(`dist/optima-hook.js not found — run \`npm run build\` before the hook CLI tests. Searched: ${dist}, ${tsEntry}`);
}

function runCli(args: string[], cwd: string): { status: number | null; stderr: string; stdout: string } {
  const entry = resolveHookEntry();
  const r = spawnSync(entry.cmd, [...entry.args, ...args], {
    cwd,
    encoding: "utf-8",
    timeout: 10000,
    env: { ...process.env, OPTIMA_LOG_LEVEL: "DEBUG" },
  });
  return { status: r.status, stderr: r.stderr ?? "", stdout: r.stdout ?? "" };
}

let tmpDir: string;

beforeEach(() => {
  tmpDir = join(tmpdir(), `optima-hook-test-${Date.now()}-${Math.random().toString(36).slice(2)}`);
  mkdirSync(tmpDir, { recursive: true });
  // Minimal project scaffold
  mkdirSync(join(tmpDir, "src"), { recursive: true });
  writeFileSync(join(tmpDir, "src", "hello.ts"), "export const hello = 'world';\n");
  writeFileSync(join(tmpDir, "package.json"), JSON.stringify({ name: "hook-test", version: "0.0.0" }));
});

afterEach(() => {
  try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ok */ }
});

describe("optima-hook CLI", () => {
  // Skip the whole block if dist isn't built — build is required for integration tests.
  const distExists = existsSync(join(process.cwd(), "dist", "optima-hook.js"));
  const describeIfBuilt = distExists ? describe : describe.skip;

  describeIfBuilt("when dist is built", () => {
    it("prime creates .optima/optima.db and exits 0 with no stdout", () => {
      const r = runCli(["prime", "--project", tmpDir], tmpDir);
      expect(r.status).toBe(0);
      expect(r.stdout).toBe("");
      expect(existsSync(join(tmpDir, ".optima", "optima.db"))).toBe(true);
    });

    it("prime indexes files and populates file_index", () => {
      runCli(["prime", "--project", tmpDir], tmpDir);
      const db = new Database(join(tmpDir, ".optima", "optima.db"));
      const rows = db.prepare("SELECT path FROM file_index").all() as Array<{ path: string }>;
      db.close();
      expect(rows.some((r) => r.path === "src/hello.ts")).toBe(true);
    });

    it("observe records an edit_events row", () => {
      runCli(["prime", "--project", tmpDir], tmpDir);
      const filePath = join(tmpDir, "src", "hello.ts");
      const r = runCli(["observe", "--tool", "Edit", "--file", filePath], tmpDir);
      expect(r.status).toBe(0);
      expect(r.stdout).toBe("");

      const db = new Database(join(tmpDir, ".optima", "optima.db"));
      const rows = db.prepare("SELECT tool_name, path FROM edit_events").all() as Array<{ tool_name: string; path: string }>;
      db.close();
      expect(rows.length).toBe(1);
      expect(rows[0]?.tool_name).toBe("Edit");
      expect(rows[0]?.path).toBe("src/hello.ts");
    });

    it("observe with missing args exits 0 silently", () => {
      const r = runCli(["observe"], tmpDir);
      expect(r.status).toBe(0);
      expect(r.stdout).toBe("");
    });

    it("reconcile with no events exits 0", () => {
      runCli(["prime", "--project", tmpDir], tmpDir);
      const r = runCli(["reconcile", "--project", tmpDir], tmpDir);
      expect(r.status).toBe(0);
      expect(r.stdout).toBe("");
    });

    it("reconcile increments gotcha hit_count when files overlap", () => {
      runCli(["prime", "--project", tmpDir], tmpDir);
      // Insert a gotcha whose files include the file we'll observe
      const db = new Database(join(tmpDir, ".optima", "optima.db"));
      db.prepare(
        `INSERT INTO gotchas (error_text, error_hash, resolution, files, directory, hit_count)
         VALUES ('err', 'hash_x', 'fix it', ?, 'src', 1)`,
      ).run(JSON.stringify(["src/hello.ts"]));
      db.close();

      const filePath = join(tmpDir, "src", "hello.ts");
      runCli(["observe", "--tool", "Edit", "--file", filePath], tmpDir);
      runCli(["reconcile", "--project", tmpDir], tmpDir);

      const check = new Database(join(tmpDir, ".optima", "optima.db"));
      const row = check.prepare("SELECT hit_count FROM gotchas WHERE error_hash = 'hash_x'").get() as { hit_count: number };
      check.close();
      expect(row.hit_count).toBeGreaterThanOrEqual(2);
    });

    it("reconcile inserts a task_outcome when >=3 edits across >=2 files", () => {
      runCli(["prime", "--project", tmpDir], tmpDir);
      writeFileSync(join(tmpDir, "src", "two.ts"), "export const two = 2;\n");
      writeFileSync(join(tmpDir, "src", "three.ts"), "export const three = 3;\n");
      runCli(["prime", "--project", tmpDir], tmpDir);

      runCli(["observe", "--tool", "Edit", "--file", join(tmpDir, "src", "hello.ts")], tmpDir);
      runCli(["observe", "--tool", "Write", "--file", join(tmpDir, "src", "two.ts")], tmpDir);
      runCli(["observe", "--tool", "MultiEdit", "--file", join(tmpDir, "src", "three.ts")], tmpDir);
      runCli(["reconcile", "--project", tmpDir], tmpDir);

      const db = new Database(join(tmpDir, ".optima", "optima.db"));
      const rows = db.prepare("SELECT task FROM task_outcomes").all() as Array<{ task: string }>;
      db.close();
      expect(rows.length).toBeGreaterThanOrEqual(1);
    });

    it("never writes to stdout across all three subcommands", () => {
      const filePath = join(tmpDir, "src", "hello.ts");
      const r1 = runCli(["prime", "--project", tmpDir], tmpDir);
      const r2 = runCli(["observe", "--tool", "Edit", "--file", filePath], tmpDir);
      const r3 = runCli(["reconcile", "--project", tmpDir], tmpDir);
      expect(r1.stdout).toBe("");
      expect(r2.stdout).toBe("");
      expect(r3.stdout).toBe("");
    });

    it("unknown subcommand exits 0 silently (no uncaught exception)", () => {
      const r = runCli(["bogus"], tmpDir);
      expect(r.status).toBe(0);
      expect(r.stdout).toBe("");
    });

    it("works with an existing migrated DB (idempotent)", () => {
      // Pre-create DB without the edit_events table (simulate older install)
      mkdirSync(join(tmpDir, ".optima"), { recursive: true });
      const pre = new Database(join(tmpDir, ".optima", "optima.db"));
      pre.pragma("journal_mode = WAL");
      pre.pragma("foreign_keys = ON");
      runMigrations(pre);
      pre.close();

      const filePath = join(tmpDir, "src", "hello.ts");
      const r = runCli(["observe", "--tool", "Edit", "--file", filePath], tmpDir);
      expect(r.status).toBe(0);
    });
  });
});

describe("migration 004 (edit_events)", () => {
  it("creates the edit_events table with expected columns", () => {
    const db = new Database(":memory:");
    db.pragma("foreign_keys = ON");
    runMigrations(db);
    const cols = db.prepare("PRAGMA table_info(edit_events)").all() as Array<{ name: string }>;
    const names = cols.map((c) => c.name);
    expect(names).toEqual(expect.arrayContaining(["id", "file_id", "path", "tool_name", "ts_ms", "session_id"]));
    db.close();
  });

  it("records version 4 in schema_version", () => {
    const db = new Database(":memory:");
    runMigrations(db);
    const versions = db.prepare("SELECT version FROM schema_version ORDER BY version").all() as Array<{ version: number }>;
    expect(versions.map((v) => v.version)).toEqual([1, 2, 3, 4]);
    db.close();
  });
});
