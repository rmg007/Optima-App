import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import BetterSqlite3 from "better-sqlite3";
import type { Migration } from "../src/db/migrations/index.js";
import { migrations } from "../src/db/migrations/index.js";
import { runMigrations } from "../src/db/migrations.js";
import {
  detectTechStack,
  detectCommands,
  analyzeProject,
} from "../src/indexer/project-analyzer.js";

function openTestDb(dir: string): BetterSqlite3.Database {
  const db = new BetterSqlite3(join(dir, "optima.db"));
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  runMigrations(db);
  return db;
}

let tmpRoot: string;
let db: BetterSqlite3.Database;

beforeEach(() => {
  tmpRoot = join(tmpdir(), `optima-pa-test-${Date.now()}`);
  mkdirSync(tmpRoot, { recursive: true });
  db = openTestDb(tmpRoot);
});

afterEach(() => {
  db.close();
  rmSync(tmpRoot, { recursive: true, force: true });
});

function writeJson(rel: string, obj: unknown) {
  const full = join(tmpRoot, rel);
  mkdirSync(join(tmpRoot, rel.split("/").slice(0, -1).join("/") || "."), { recursive: true });
  writeFileSync(full, JSON.stringify(obj, null, 2));
}

function writeFile(rel: string, content: string) {
  const full = join(tmpRoot, rel);
  mkdirSync(join(tmpRoot, rel.split("/").slice(0, -1).join("/") || "."), { recursive: true });
  writeFileSync(full, content);
}

// ── detectTechStack ───────────────────────────────────────────────────────────

describe("detectTechStack", () => {
  it("detects bun from bun.lockb", async () => {
    writeFile("bun.lockb", "");
    const result = await detectTechStack(tmpRoot);
    expect(result).toContain("bun");
  });

  it("does not include bun without lock file", async () => {
    const result = await detectTechStack(tmpRoot);
    expect(result).not.toContain("bun");
  });

  it("detects typescript from package.json", async () => {
    writeJson("package.json", { dependencies: { typescript: "^5.0.0" } });
    const result = await detectTechStack(tmpRoot);
    expect(result).toContain("typescript");
  });

  it("detects typescript from tsconfig.json", async () => {
    writeFile("tsconfig.json", "{}");
    const result = await detectTechStack(tmpRoot);
    expect(result).toContain("typescript");
  });

  it("detects vitest from devDependencies", async () => {
    writeJson("package.json", { devDependencies: { vitest: "^4.0.0" } });
    const result = await detectTechStack(tmpRoot);
    expect(result).toContain("vitest");
  });

  it("detects drizzle from dependencies", async () => {
    writeJson("package.json", { dependencies: { "drizzle-orm": "^0.40.0" } });
    const result = await detectTechStack(tmpRoot);
    expect(result).toContain("drizzle");
  });

  it("detects mcp from @modelcontextprotocol/sdk", async () => {
    writeJson("package.json", { dependencies: { "@modelcontextprotocol/sdk": "^1.0.0" } });
    const result = await detectTechStack(tmpRoot);
    expect(result).toContain("mcp");
  });

  it("returns alphabetically sorted array", async () => {
    writeJson("package.json", {
      dependencies: { typescript: "^5.0.0", vitest: "^4.0.0", "drizzle-orm": "^0.40.0" },
    });
    const result = await detectTechStack(tmpRoot);
    const sorted = [...result].sort();
    expect(result).toEqual(sorted);
  });

  it("deduplicates labels (tsconfig + typescript dep)", async () => {
    writeJson("package.json", { dependencies: { typescript: "^5.0.0" } });
    writeFile("tsconfig.json", "{}");
    const result = await detectTechStack(tmpRoot);
    expect(result.filter((l) => l === "typescript")).toHaveLength(1);
  });

  it("detects go from go.mod", async () => {
    writeFile("go.mod", "module example.com/myapp\n\ngo 1.21\n");
    const result = await detectTechStack(tmpRoot);
    expect(result).toContain("go");
  });
});

// ── detectCommands ────────────────────────────────────────────────────────────

describe("detectCommands", () => {
  it("returns null for all commands when no package.json", async () => {
    const result = await detectCommands(tmpRoot);
    expect(result.build).toBeNull();
    expect(result.test).toBeNull();
    expect(result.lint).toBeNull();
  });

  it("detects build/test/lint from scripts", async () => {
    writeJson("package.json", {
      scripts: { build: "tsup", test: "vitest run", lint: "tsc --noEmit" },
    });
    const result = await detectCommands(tmpRoot);
    expect(result.build).toBe("bun run build");
    expect(result.test).toBe("bun run test");
    expect(result.lint).toBe("bun run lint");
  });

  it("fallback: test:run if no test script", async () => {
    writeJson("package.json", { scripts: { "test:run": "vitest run" } });
    const result = await detectCommands(tmpRoot);
    expect(result.test).toBe("bun run test:run");
  });

  it("fallback: check if no lint script", async () => {
    writeJson("package.json", { scripts: { check: "tsc --noEmit" } });
    const result = await detectCommands(tmpRoot);
    expect(result.lint).toBe("bun run check");
  });
});

// ── analyzeProject ────────────────────────────────────────────────────────────

describe("analyzeProject", () => {
  it("populates project_meta table on first call", async () => {
    writeJson("package.json", {
      name: "my-app",
      description: "A test application",
      dependencies: { typescript: "^5.0.0" },
      scripts: { test: "vitest run" },
    });

    await analyzeProject(db, tmpRoot);

    const row = db.prepare("SELECT * FROM project_meta WHERE id = 1").get() as Record<string, unknown>;
    expect(row).toBeTruthy();
    expect(row.name).toBe("my-app");
  });

  it("detects tech stack and stores as JSON", async () => {
    writeJson("package.json", {
      name: "my-app",
      dependencies: { typescript: "^5.0.0", "drizzle-orm": "^0.40.0" },
    });

    const result = await analyzeProject(db, tmpRoot);
    expect(result.techStack).toContain("typescript");
    expect(result.techStack).toContain("drizzle");
    // bun is only detected if bun.lockb/bun.lock/bunfig.toml exists

    const row = db.prepare("SELECT tech_stack FROM project_meta WHERE id = 1").get() as { tech_stack: string };
    const parsed = JSON.parse(row.tech_stack);
    expect(parsed).toContain("typescript");
  });

  it("extracts purpose from README.md first non-heading line", async () => {
    writeFile("README.md", "# My App\n\nA headless MCP server for project indexing.\n\nMore info...");
    writeJson("package.json", { name: "my-app" });

    const result = await analyzeProject(db, tmpRoot);
    expect(result.purpose).toBe("A headless MCP server for project indexing.");
  });

  it("falls back to package.json description if no README", async () => {
    writeJson("package.json", { name: "my-app", description: "My package description" });

    const result = await analyzeProject(db, tmpRoot);
    expect(result.purpose).toBe("My package description");
  });

  it("returns null purpose if neither README nor description", async () => {
    writeJson("package.json", { name: "my-app" });
    const result = await analyzeProject(db, tmpRoot);
    expect(result.purpose).toBeNull();
  });

  it("detects linters and stores as JSON array", async () => {
    writeJson("package.json", { name: "my-app" });
    writeFile(".eslintrc.json", "{}");
    writeFile(".prettierrc", "{}");

    const result = await analyzeProject(db, tmpRoot);
    expect(result.linterDetected).toContain("eslint");
    expect(result.linterDetected).toContain("prettier");

    const row = db.prepare("SELECT linter_detected FROM project_meta WHERE id = 1").get() as { linter_detected: string };
    const parsed = JSON.parse(row.linter_detected);
    expect(parsed).toContain("eslint");
  });

  it("returns null linterDetected when no linters found", async () => {
    writeJson("package.json", { name: "my-app" });
    const result = await analyzeProject(db, tmpRoot);
    expect(result.linterDetected).toBeNull();
  });

  it("detects biome.json as biome linter", async () => {
    writeJson("package.json", { name: "my-app" });
    writeFile("biome.json", "{}");

    const result = await analyzeProject(db, tmpRoot);
    expect(result.linterDetected).toContain("biome");
  });

  it("detects ruff from pyproject.toml with [tool.ruff]", async () => {
    writeJson("package.json", { name: "my-app" });
    writeFile("pyproject.toml", "[tool.poetry]\nname = 'app'\n\n[tool.ruff]\nline-length = 88\n");

    const result = await analyzeProject(db, tmpRoot);
    expect(result.linterDetected).toContain("ruff");
  });

  it("does NOT detect ruff from pyproject.toml without [tool.ruff]", async () => {
    writeJson("package.json", { name: "my-app" });
    writeFile("pyproject.toml", "[tool.poetry]\nname = 'app'\n");

    const result = await analyzeProject(db, tmpRoot);
    expect(result.linterDetected ?? []).not.toContain("ruff");
  });

  it("stores key dependencies matching DEPENDENCY_MAP", async () => {
    writeJson("package.json", {
      name: "my-app",
      dependencies: {
        "drizzle-orm": "^0.40.0",
        "@modelcontextprotocol/sdk": "^1.0.0",
        "some-random-dep": "^1.0.0",
      },
    });

    const result = await analyzeProject(db, tmpRoot);
    expect(result.keyDependencies).toBeTruthy();
    const names = result.keyDependencies!.map((d) => d.name);
    expect(names).toContain("drizzle-orm");
    expect(names).toContain("@modelcontextprotocol/sdk");
    expect(names).not.toContain("some-random-dep");
    expect(result.keyDependencies![0].detected_from).toBe("package.json");
  });

  it("upserts on second call — updates existing row", async () => {
    writeJson("package.json", { name: "my-app", description: "v1" });
    await analyzeProject(db, tmpRoot);

    writeJson("package.json", { name: "my-app-v2", description: "v2" });
    await analyzeProject(db, tmpRoot);

    const rows = db.prepare("SELECT COUNT(*) as cnt FROM project_meta").get() as { cnt: number };
    expect(rows.cnt).toBe(1);

    const row = db.prepare("SELECT name FROM project_meta WHERE id = 1").get() as { name: string };
    expect(row.name).toBe("my-app-v2");
  });

  it("falls back to directory name when no package.json", async () => {
    const result = await analyzeProject(db, tmpRoot);
    const lastSegment = tmpRoot.split(/[/\\]/).filter(Boolean).pop()!;
    expect(result.name).toBe(lastSegment);
  });
});
