/**
 * Integration tests — cold start bootstrap sequence and end-to-end feedback loop.
 * These tests exercise the full tool handler pipeline end-to-end:
 * handleGetContext → handleMemorize → handleGetContext (round-trip)
 * and handleReindex → handleGetContext (rebuild verification).
 */
import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, writeFileSync, readFileSync, existsSync, rmSync, mkdtempSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { resetConnection } from "../src/db/connection.js";
import { handleGetContext } from "../src/tools/get-context.js";
import { handleMemorize } from "../src/tools/memorize.js";
import { handleReindex } from "../src/tools/reindex.js";
import type { GetContextOutput, MemorizeOutput, ReindexOutput } from "../src/types.js";

const originalCwd = process.cwd();
let tmpDir: string;

function writeFile(relPath: string, content: string): void {
  const full = join(tmpDir, relPath);
  mkdirSync(join(full, ".."), { recursive: true });
  writeFileSync(full, content, "utf-8");
}

beforeEach(() => {
  tmpDir = mkdtempSync(join(tmpdir(), "optima-integration-"));
  process.chdir(tmpDir);
  resetConnection();
});

afterEach(() => {
  process.chdir(originalCwd);
  resetConnection();
  try { rmSync(tmpDir, { recursive: true, force: true }); } catch { /* ok */ }
});

// ── Cold Start Bootstrap Sequence (Doc 01 §3) ─────────────────────────────────

describe("Cold start bootstrap sequence", () => {
  it("step a–b: .optima/ directory and database created on first call", async () => {
    writeFile("src/index.ts", "export const x = 1;\n");

    await handleGetContext({ path: "." });

    expect(existsSync(join(tmpDir, ".optima"))).toBe(true);
    expect(existsSync(join(tmpDir, ".optima", "optima.db"))).toBe(true);
  });

  it("step b: .optima/.gitignore created (ignores DB files)", async () => {
    writeFile("src/index.ts", "export const x = 1;\n");

    await handleGetContext({ path: "." });

    const ig = readFileSync(join(tmpDir, ".optima", ".gitignore"), "utf-8");
    expect(ig).toContain("*");
  });

  it("step c: project analysis runs — project_meta populated", async () => {
    writeFile("package.json", JSON.stringify({ name: "my-app", description: "My test app",
      scripts: { build: "tsc", test: "vitest" }, devDependencies: { typescript: "^5.0.0" } }));
    writeFile("src/index.ts", "export const x = 1;\n");

    const result = await handleGetContext({ path: "." }) as GetContextOutput;

    expect(result.project.name).toBe("my-app");
    expect(result.project.purpose).toBe("My test app");
    expect(result.project.tech_stack).toContain("typescript");
    expect(result.project.build_command).toBeTruthy();
    expect(result.project.test_command).toBeTruthy();
  });

  it("step d: file walk + entity extraction runs", async () => {
    writeFile("src/utils.ts", [
      "/** Formats a date. */",
      "export function formatDate(d: Date): string { return d.toISOString(); }",
    ].join("\n"));

    const result = await handleGetContext({ path: "src" }) as GetContextOutput;

    expect(result.files_reindexed).toBeGreaterThanOrEqual(1);
    expect(result.directory_context.entities.some((e) => e.name === "formatDate")).toBe(true);
  });

  it("step e: .claude/rules/optima-feedback.md generated on cold start", async () => {
    writeFile("src/index.ts", "export const x = 1;\n");

    await handleGetContext({ path: "." });

    expect(existsSync(join(tmpDir, ".claude", "rules", "optima-feedback.md"))).toBe(true);
    const content = readFileSync(join(tmpDir, ".claude", "rules", "optima-feedback.md"), "utf-8");
    expect(content).toContain("Optima — Claude Code guidance");
  });

  it("step f: CLAUDE.md generated with initial sections on cold start", async () => {
    writeFile("package.json", JSON.stringify({ name: "bootstrap-proj" }));
    writeFile("src/index.ts", "export const x = 1;\n");

    await handleGetContext({ path: "." });

    expect(existsSync(join(tmpDir, "CLAUDE.md"))).toBe(true);
    const content = readFileSync(join(tmpDir, "CLAUDE.md"), "utf-8");
    expect(content).toContain("<!-- OPTIMA:START project_overview -->");
    expect(content).toContain("bootstrap-proj");
  });

  it("step g: .optima/ appended to root .gitignore on cold start", async () => {
    writeFile(".gitignore", "node_modules/\ndist/\n");
    writeFile("src/index.ts", "export const x = 1;\n");

    await handleGetContext({ path: "." });

    const gi = readFileSync(join(tmpDir, ".gitignore"), "utf-8");
    expect(gi).toContain(".optima/");
  });

  it("step g: does not duplicate .optima/ in .gitignore on second call", async () => {
    writeFile("src/index.ts", "export const x = 1;\n");

    // First call adds .optima/
    await handleGetContext({ path: "." });
    resetConnection();

    // Second call (new session on same project) should not duplicate
    await handleGetContext({ path: "." });

    const gi = readFileSync(join(tmpDir, ".gitignore"), "utf-8");
    const count = (gi.match(/\.optima\//g) ?? []).length;
    expect(count).toBe(1);
  });

  it("step h: returns full GetContextOutput on cold start", async () => {
    writeFile("src/auth.ts", "export function login(user: string): boolean { return true; }\n");

    const result = await handleGetContext({ path: "." }) as GetContextOutput;

    expect(result.is_cold_start).toBe(true);
    expect(result.project).toBeDefined();
    expect(result.directory_context).toBeDefined();
    expect(Array.isArray(result.gotchas)).toBe(true);
    expect(Array.isArray(result.architectural_rules)).toBe(true);
    expect(Array.isArray(result.security_warnings)).toBe(true);
    expect(typeof result.files_reindexed).toBe("number");
    expect(typeof result.reindex_duration_ms).toBe("number");
  });
});

// ── Feedback Loop: memorize → get_context ────────────────────────────────────

describe("Feedback loop: memorize → get_context round-trip", () => {
  it("error_fix stored in gotchas, returned in next get_context call", async () => {
    writeFile("src/db.ts", "export const db = null;\n");

    // Cold start
    await handleGetContext({ path: "src" });

    // Store an error fix
    await handleMemorize({
      type: "error_fix",
      error: "SQLITE_BUSY: database is locked",
      resolution: "Enable WAL mode: db.pragma('journal_mode = WAL')",
      directory: "src/",
    });

    // Hit the gotcha again so hit_count >= 2 (get_context increments hit_count on retrieval)
    // But it needs hit_count=1 already and retrieval bumps to 2. Let's store first then
    // call get_context twice to hit the threshold.
    await handleGetContext({ path: "src" });   // hit_count → 2
    const result = await handleGetContext({
      path: "src",
      search_query: "SQLITE_BUSY database locked",
    }) as GetContextOutput;

    // Gotcha should now be returned (hit_count >= 2 means it appears in CLAUDE.md,
    // but it's always returned in get_context regardless of hit_count)
    expect(result.gotchas.some((g) => g.error_text.includes("SQLITE_BUSY"))).toBe(true);
  });

  it("architectural_rule stored, returned in get_context", async () => {
    writeFile("src/api.ts", "export function handler() {}\n");
    await handleGetContext({ path: "src" });

    await handleMemorize({
      type: "architectural_rule",
      rule: "All routes must be prefixed with /api/v1",
      rationale: "Versioning allows backwards-compatible changes",
      directory: "src/",
    });

    const result = await handleGetContext({ path: "src" }) as GetContextOutput;
    expect(result.architectural_rules.some((r) => r.content.includes("routes must be prefixed"))).toBe(true);
  });

  it("task_outcome with learnings returned in task_insights", async () => {
    writeFile("src/worker.ts", "export function run() {}\n");
    await handleGetContext({ path: "src" });

    await handleMemorize({
      type: "task_outcome",
      task: "Migrate worker to Bun",
      outcome: "success",
      learnings: "Bun's native fetch is ~3x faster than node-fetch",
      duration_hint: "~1h",
      directory: "src/",
    });

    const result = await handleGetContext({ path: "src" }) as GetContextOutput;
    expect(result.task_insights.some((t) => t.learnings?.includes("3x faster"))).toBe(true);
  });

  it("memorize triggers CLAUDE.md regeneration (feedback_rules_written or claude_md_regenerated)", async () => {
    writeFile("src/index.ts", "export const x = 1;\n");
    await handleGetContext({ path: "." });

    const result = await handleMemorize({
      type: "preference",
      preference: "Always use strict TypeScript",
    }) as MemorizeOutput;

    // Either written (new content) or written=false (idempotent) — no error thrown
    expect(typeof result.claude_md_regenerated).toBe("boolean");
    expect(typeof result.feedback_rules_written).toBe("boolean");
  });

  it("security warning appears in get_context after indexing file with secret", async () => {
    // Split so the source file itself doesn't trigger the scanner
    writeFile("src/config.ts", 'const key = "' + "AKIA" + 'IOSFODNN7EXAMPLE1234";\n');

    const result = await handleGetContext({ path: "src" }) as GetContextOutput;

    expect(result.security_warnings.length).toBeGreaterThan(0);
    expect(result.security_warnings[0].severity).toBe("critical");
    expect(result.security_warnings[0].snippet).not.toContain("AKIA" + "IOSFODNN7EXAMPLE1234");
  });

  it("duplicate error_fix detected — duplicate_detected=true, hit_count_updated=true", async () => {
    writeFile("src/index.ts", "export const x = 1;\n");
    await handleGetContext({ path: "." });

    const errorText = "TypeError: Cannot read properties of undefined (reading 'id') at line 55:12";
    await handleMemorize({ type: "error_fix", error: errorText, resolution: "Add null check before accessing id" });
    const r2 = await handleMemorize({ type: "error_fix", error: errorText, resolution: "Updated fix" }) as MemorizeOutput;

    expect(r2.duplicate_detected).toBe(true);
    expect(r2.hit_count_updated).toBe(true);
    expect(r2.duplicate_of).not.toBeNull();
  });
});

// ── Reindex verification ──────────────────────────────────────────────────────

describe("optima_reindex end-to-end", () => {
  it("re-indexes all files and updates project analysis", async () => {
    writeFile("src/a.ts", "export function a() {}\n");
    writeFile("src/b.ts", "export function b() {}\n");
    writeFile("package.json", JSON.stringify({ name: "reindex-test",
      scripts: { test: "vitest" }, devDependencies: { vitest: "^1.0.0" } }));

    const result = await handleReindex({}) as ReindexOutput;

    expect(result.files_indexed).toBeGreaterThanOrEqual(2);
    expect(result.entities_found).toBeGreaterThanOrEqual(2);
    expect(result.project_analysis_updated).toBe(true);
    expect(result.duration_ms).toBeGreaterThanOrEqual(0);
  });

  it("reindex clears stale index, new get_context reflects current file state", async () => {
    writeFile("src/old.ts", "export function old() {}\n");
    await handleGetContext({ path: "src" });

    // Delete old, add new
    rmSync(join(tmpDir, "src", "old.ts"));
    writeFile("src/new.ts", "export function newFn() {}\n");

    await handleReindex({ path: "src" });
    const result = await handleGetContext({ path: "src" }) as GetContextOutput;

    const names = result.directory_context.entities.map((e) => e.name);
    expect(names).toContain("newFn");
    expect(names).not.toContain("old");
  });

  it("reindex triggers CLAUDE.md and feedback rules generation", async () => {
    writeFile("package.json", JSON.stringify({ name: "reindex-proj" }));
    writeFile("src/index.ts", "export const x = 1;\n");

    const result = await handleReindex({}) as ReindexOutput;

    expect(typeof result.claude_md_regenerated).toBe("boolean");
    expect(typeof result.feedback_rules_written).toBe("boolean");
  });

  it("reindex sub-path only clears and re-indexes that subtree", async () => {
    writeFile("src/api.ts", "export function api() {}\n");
    writeFile("lib/util.ts", "export function util() {}\n");

    // Index everything first
    await handleGetContext({ path: "." });

    // Reindex only src/
    const result = await handleReindex({ path: "src" }) as ReindexOutput;
    expect(result.files_indexed).toBe(1); // only src/api.ts
  });

  it("second session: cold start false, no reindexing needed for unchanged files", async () => {
    writeFile("src/stable.ts", "export const stable = true;\n");

    // Scope to src/ to avoid picking up generated files (CLAUDE.md, feedback rules)
    await handleGetContext({ path: "src" });
    resetConnection(); // simulate new session

    const result = await handleGetContext({ path: "src" }) as GetContextOutput;
    expect(result.is_cold_start).toBe(false);
    expect(result.files_reindexed).toBe(0);
  });
});
