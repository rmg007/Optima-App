import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, writeFileSync, readFileSync, rmSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import BetterSqlite3 from "better-sqlite3";
import { runMigrations } from "../src/db/migrations.js";
import { generateClaudeMd } from "../src/generator/claude-md.js";
import { writeFeedbackRules } from "../src/generator/feedback-rules.js";
import { upsertByHash, insertTaskOutcome } from "../src/memory/gotcha-ledger.js";
import { insert as insertRule } from "../src/memory/rules-store.js";

// ── Test helpers ──────────────────────────────────────────────────────────────

function openDb(dir: string): BetterSqlite3.Database {
  const db = new BetterSqlite3(join(dir, "optima.db"));
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  runMigrations(db);
  return db;
}

function seedProjectMeta(db: BetterSqlite3.Database, overrides: Record<string, unknown> = {}): void {
  db.prepare(`
    INSERT INTO project_meta (id, name, root_path, tech_stack, build_command, test_command, lint_command,
      project_purpose, linter_detected, key_dependencies)
    VALUES (1, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      name=excluded.name, root_path=excluded.root_path, tech_stack=excluded.tech_stack,
      build_command=excluded.build_command, test_command=excluded.test_command,
      lint_command=excluded.lint_command, project_purpose=excluded.project_purpose,
      linter_detected=excluded.linter_detected, key_dependencies=excluded.key_dependencies
  `).run(
    overrides.name ?? "test-project",
    overrides.root_path ?? "/test",
    overrides.tech_stack ?? JSON.stringify(["typescript", "vitest"]),
    overrides.build_command ?? "bun run build",
    overrides.test_command ?? "bun run test",
    overrides.lint_command ?? "bun run lint",
    overrides.project_purpose ?? "A test project",
    overrides.linter_detected ?? null,
    overrides.key_dependencies ?? null,
  );
}

/** Insert a gotcha and bump hit_count to the given value. */
function seedGotcha(db: BetterSqlite3.Database, hitCount: number, opts: Record<string, string> = {}): number {
  const { id } = upsertByHash(db, {
    errorText: opts.error ?? "Cannot find module 'foo'",
    errorHash: opts.hash ?? `hash-${Date.now()}-${Math.random()}`,
    resolution: opts.resolution ?? "npm install foo",
    rootCause: null, dependencyVersion: null,
    files: [], directory: null, tags: [],
  });
  if (hitCount > 1) {
    db.prepare(`UPDATE gotchas SET hit_count = ? WHERE id = ?`).run(hitCount, id);
  }
  return id;
}

let tmpDir: string;
let db: BetterSqlite3.Database;

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "optima-gen-"));
  db = openDb(tmpDir);
});

afterEach(() => {
  db.close();
  try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ok */ }
});

// ── feedback-rules ────────────────────────────────────────────────────────────

describe("writeFeedbackRules", () => {
  it("creates .claude/rules/optima-feedback.md and returns true", async () => {
    const written = await writeFeedbackRules(tmpDir);
    expect(written).toBe(true);

    const content = readFileSync(join(tmpDir, ".claude", "rules", "optima-feedback.md"), "utf-8");
    expect(content).toContain("Optima — Claude Code guidance");
    expect(content).toContain("optima_get_context");
  });

  it("returns false when file already exists with identical content", async () => {
    await writeFeedbackRules(tmpDir);
    const written = await writeFeedbackRules(tmpDir);
    expect(written).toBe(false);
  });

  it("creates .claude/rules/ directory if it does not exist", async () => {
    await writeFeedbackRules(tmpDir);
    const { existsSync } = await import("node:fs");
    expect(existsSync(join(tmpDir, ".claude", "rules"))).toBe(true);
  });

  it("overwrites and returns true when existing content differs", async () => {
    mkdirSync(join(tmpDir, ".claude", "rules"), { recursive: true });
    writeFileSync(join(tmpDir, ".claude", "rules", "optima-feedback.md"), "stale content");
    const written = await writeFeedbackRules(tmpDir);
    expect(written).toBe(true);
    const content = readFileSync(join(tmpDir, ".claude", "rules", "optima-feedback.md"), "utf-8");
    expect(content).toContain("Optima — Claude Code guidance");
  });

  it("content includes the two advisory sections and frontmatter", async () => {
    await writeFeedbackRules(tmpDir);
    const content = readFileSync(join(tmpDir, ".claude", "rules", "optima-feedback.md"), "utf-8");
    expect(content).toContain("paths: \"**/*\"");
    expect(content).toContain("When starting work in a directory");
    expect(content).toContain("After fixing a non-trivial error");
    expect(content).toContain("optima_memorize");
  });
});

// ── generateClaudeMd ──────────────────────────────────────────────────────────

describe("generateClaudeMd", () => {
  it("returns written=false when project_meta is missing", async () => {
    const result = await generateClaudeMd(db, tmpDir);
    expect(result.written).toBe(false);
  });

  it("creates CLAUDE.md with project_overview on first call", async () => {
    seedProjectMeta(db);
    const result = await generateClaudeMd(db, tmpDir);
    expect(result.written).toBe(true);

    const content = readFileSync(join(tmpDir, "CLAUDE.md"), "utf-8");
    expect(content).toContain("<!-- OPTIMA:START project_overview -->");
    expect(content).toContain("<!-- OPTIMA:END project_overview -->");
    expect(content).toContain("test-project");
  });

  it("project_overview includes tech_stack and commands", async () => {
    seedProjectMeta(db);
    await generateClaudeMd(db, tmpDir);
    const content = readFileSync(join(tmpDir, "CLAUDE.md"), "utf-8");
    expect(content).toContain("typescript");
    expect(content).toContain("bun run build");
    expect(content).toContain("bun run test");
  });

  it("includes project_purpose when set", async () => {
    seedProjectMeta(db, { project_purpose: "A headless MCP server" });
    await generateClaudeMd(db, tmpDir);
    const content = readFileSync(join(tmpDir, "CLAUDE.md"), "utf-8");
    expect(content).toContain("A headless MCP server");
  });

  it("omits architecture_rules section when no rules exist", async () => {
    seedProjectMeta(db);
    await generateClaudeMd(db, tmpDir);
    const content = readFileSync(join(tmpDir, "CLAUDE.md"), "utf-8");
    expect(content).not.toContain("architecture_rules");
  });

  it("includes architecture_rules section when rules exist", async () => {
    seedProjectMeta(db);
    insertRule(db, { type: "architectural_rule", content: "Use Zod for all input validation",
      rationale: "Prevents runtime type errors", directory: null, files: [], tags: [] });
    await generateClaudeMd(db, tmpDir);
    const content = readFileSync(join(tmpDir, "CLAUDE.md"), "utf-8");
    expect(content).toContain("architecture_rules");
    expect(content).toContain("Use Zod for all input validation");
  });

  it("excludes gotchas with hit_count < 2", async () => {
    seedProjectMeta(db);
    seedGotcha(db, 1, { error: "rare error once", hash: "hash-1" });
    await generateClaudeMd(db, tmpDir);
    const content = readFileSync(join(tmpDir, "CLAUDE.md"), "utf-8");
    expect(content).not.toContain("known_gotchas");
  });

  it("includes gotchas with hit_count >= 2", async () => {
    seedProjectMeta(db);
    seedGotcha(db, 3, { error: "Module not found error", hash: "hash-2", resolution: "Run npm install" });
    await generateClaudeMd(db, tmpDir);
    const content = readFileSync(join(tmpDir, "CLAUDE.md"), "utf-8");
    expect(content).toContain("known_gotchas");
    expect(content).toContain("Module not found error");
    expect(content).toContain("Run npm install");
  });

  it("includes patterns section with example as code block", async () => {
    seedProjectMeta(db);
    insertRule(db, { type: "pattern", content: "Use Result<T,E> for error handling",
      rationale: "const r = await getUser(id);", directory: null, files: [], tags: [] });
    await generateClaudeMd(db, tmpDir);
    const content = readFileSync(join(tmpDir, "CLAUDE.md"), "utf-8");
    expect(content).toContain("patterns");
    expect(content).toContain("Result<T,E>");
  });

  it("includes preferences section", async () => {
    seedProjectMeta(db);
    insertRule(db, { type: "preference", content: "Always use named exports",
      rationale: null, directory: null, files: [], tags: [] });
    await generateClaudeMd(db, tmpDir);
    const content = readFileSync(join(tmpDir, "CLAUDE.md"), "utf-8");
    expect(content).toContain("preferences");
    expect(content).toContain("Always use named exports");
  });

  it("excludes task_insights without learnings", async () => {
    seedProjectMeta(db);
    insertTaskOutcome(db, { task: "Boring task", outcome: "success", learnings: null,
      files: [], directory: null, durationHint: null, tags: [] });
    await generateClaudeMd(db, tmpDir);
    const content = readFileSync(join(tmpDir, "CLAUDE.md"), "utf-8");
    expect(content).not.toContain("task_insights");
  });

  it("includes task_insights when learnings present", async () => {
    seedProjectMeta(db);
    insertTaskOutcome(db, { task: "Auth refactor", outcome: "success",
      learnings: "Breaking changes need migration scripts",
      files: [], directory: null, durationHint: "~2h", tags: [] });
    await generateClaudeMd(db, tmpDir);
    const content = readFileSync(join(tmpDir, "CLAUDE.md"), "utf-8");
    expect(content).toContain("task_insights");
    expect(content).toContain("Breaking changes need migration scripts");
  });

  it("returns written=false on second call with no data changes (hash match)", async () => {
    seedProjectMeta(db);
    await generateClaudeMd(db, tmpDir);
    const result = await generateClaudeMd(db, tmpDir);
    expect(result.written).toBe(false);
  });

  it("returns written=true after new gotcha added", async () => {
    seedProjectMeta(db);
    await generateClaudeMd(db, tmpDir);
    seedGotcha(db, 2, { error: "New breaking error", hash: "hash-new", resolution: "New fix" });
    const result = await generateClaudeMd(db, tmpDir);
    expect(result.written).toBe(true);
  });

  it("preserves human-authored content outside markers", async () => {
    seedProjectMeta(db);
    writeFileSync(join(tmpDir, "CLAUDE.md"),
      "# My Project\n\nHuman-authored notes here.\n\n## Custom Section\n\nCustom content.\n");
    await generateClaudeMd(db, tmpDir);
    const content = readFileSync(join(tmpDir, "CLAUDE.md"), "utf-8");
    expect(content).toContain("Human-authored notes here.");
    expect(content).toContain("Custom content.");
    expect(content).toContain("<!-- OPTIMA:START project_overview -->");
  });

  it("updates section in-place on re-generation", async () => {
    seedProjectMeta(db);
    await generateClaudeMd(db, tmpDir);
    // Change project name and regenerate
    seedProjectMeta(db, { name: "renamed-project" });
    const result = await generateClaudeMd(db, tmpDir);
    expect(result.written).toBe(true);
    const content = readFileSync(join(tmpDir, "CLAUDE.md"), "utf-8");
    expect(content).toContain("renamed-project");
    // Only one project_overview section
    const startCount = (content.match(/<!-- OPTIMA:START project_overview -->/g) ?? []).length;
    expect(startCount).toBe(1);
  });

  it("returns instructionCount as a number", async () => {
    seedProjectMeta(db);
    const result = await generateClaudeMd(db, tmpDir);
    expect(typeof result.instructionCount).toBe("number");
    expect(result.instructionCount).toBeGreaterThan(0);
  });
});
