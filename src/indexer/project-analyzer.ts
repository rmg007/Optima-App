import { readFile } from "node:fs/promises";
import { join, dirname, resolve } from "node:path";
import { existsSync, readdirSync } from "node:fs";
import type BetterSqlite3 from "better-sqlite3";
import type { DependencyInfo } from "../types.js";
import { logger } from "../utils/logger.js";

export interface ProjectAnalysis {
  name: string;
  purpose: string | null;
  techStack: string[];
  buildCommand: string | null;
  testCommand: string | null;
  lintCommand: string | null;
  linterDetected: string[] | null;
  keyDependencies: DependencyInfo[] | null;
}

// ── Analysis Root Detection ───────────────────────────────────────────────────

/**
 * Find the best directory to run project analysis from.
 *
 * Walks UP from `resolved` toward `projectRoot`, returning the first ancestor
 * that looks like a project root (has package.json, pyproject.toml, Cargo.toml,
 * or go.mod). Falls back to `projectRoot` if nothing found.
 *
 * This handles the case where Claude Code is opened at a workspace parent
 * (e.g. `C:/dev/workspace`) but the actual project lives in a subdirectory
 * (e.g. `C:/dev/workspace/my-app`). Without this, `analyzeProject` would try
 * to read `C:/dev/workspace/package.json` which doesn't exist and return all nulls.
 */
export function findAnalysisRoot(projectRoot: string, resolved: string): string {
  const norm = (p: string) => resolve(p).replace(/\\/g, "/");
  const normRoot = norm(projectRoot);
  let current = resolve(resolved);

  while (true) {
    if (
      existsSync(join(current, "package.json")) ||
      existsSync(join(current, "pyproject.toml")) ||
      existsSync(join(current, "Cargo.toml")) ||
      existsSync(join(current, "go.mod"))
    ) {
      logger.debug("project-analyzer", "findAnalysisRoot resolved", {
        requested: resolved,
        project_root: projectRoot,
        analysis_root: current,
      });
      return current;
    }

    const normCurrent = norm(current);
    if (normCurrent === normRoot) break;

    const parent = dirname(current);
    if (norm(parent) === normCurrent) break; // reached filesystem root
    current = parent;
  }

  return projectRoot;
}

// ── Tech Stack Detection ──────────────────────────────────────────────────────

const DEPENDENCY_MAP: Record<string, string> = {
  typescript: "typescript",
  react: "react",
  next: "next.js",
  vue: "vue",
  svelte: "svelte",
  "@angular/core": "angular",
  express: "express",
  fastify: "fastify",
  hono: "hono",
  "drizzle-orm": "drizzle",
  prisma: "prisma",
  vitest: "vitest",
  jest: "jest",
  tailwindcss: "tailwind",
  "@modelcontextprotocol/sdk": "mcp",
};

const CONFIG_SIGNALS: Record<string, string> = {
  "tsconfig.json": "typescript",
  "pyproject.toml": "python",
  "Cargo.toml": "rust",
  "go.mod": "go",
  "Gemfile": "ruby",
  "pom.xml": "java",
  "build.gradle": "java",
};

export async function detectTechStack(projectRoot: string): Promise<string[]> {
  const labels = new Set<string>();

  // 1. Scan package.json dependencies
  try {
    const pkg = JSON.parse(await readFile(join(projectRoot, "package.json"), "utf-8"));
    const allDeps = { ...pkg.dependencies, ...pkg.devDependencies };
    for (const depName of Object.keys(allDeps)) {
      for (const [pattern, label] of Object.entries(DEPENDENCY_MAP)) {
        if (depName === pattern || depName.includes(pattern)) {
          labels.add(label);
        }
      }
    }
  } catch { /* no package.json */ }

  // 2. Check config file signals
  for (const [file, label] of Object.entries(CONFIG_SIGNALS)) {
    if (existsSync(join(projectRoot, file))) {
      labels.add(label);
    }
  }

  // 3. Detect bun from bun.lockb or bunfig.toml (not hardcoded — project may use npm/yarn/pnpm)
  if (existsSync(join(projectRoot, "bun.lockb")) || existsSync(join(projectRoot, "bun.lock")) || existsSync(join(projectRoot, "bunfig.toml"))) {
    labels.add("bun");
  }

  return [...labels].sort();
}

// ── Command Detection ─────────────────────────────────────────────────────────

export interface DetectedCommands {
  build: string | null;
  test: string | null;
  lint: string | null;
}

export async function detectCommands(projectRoot: string): Promise<DetectedCommands> {
  const result: DetectedCommands = { build: null, test: null, lint: null };

  try {
    const pkg = JSON.parse(await readFile(join(projectRoot, "package.json"), "utf-8"));
    const scripts = pkg.scripts ?? {};

    if (scripts.build) result.build = "bun run build";
    if (scripts.test) result.test = "bun run test";
    if (scripts.lint) result.lint = "bun run lint";

    // Fallbacks: check for common patterns
    if (!result.test && scripts["test:run"]) result.test = "bun run test:run";
    if (!result.lint && scripts.check) result.lint = "bun run check";
  } catch { /* no package.json */ }

  return result;
}

// ── Linter Detection ──────────────────────────────────────────────────────────

async function detectLinters(projectRoot: string): Promise<string[] | null> {
  const found: string[] = [];

  // Helper: check if any file matching a glob-like pattern exists in the root
  const rootFiles = (() => {
    try {
      return readdirSync(projectRoot);
    } catch {
      return [];
    }
  })();

  const hasFile = (name: string) => existsSync(join(projectRoot, name));
  const hasPrefix = (prefix: string) => rootFiles.some((f) => f.startsWith(prefix));
  const hasPattern = (pattern: RegExp) => rootFiles.some((f) => pattern.test(f));

  // ESLint: eslint.config.*, .eslintrc.*, .eslintrc
  if (
    hasPattern(/^eslint\.config\./i) ||
    hasPattern(/^\.eslintrc(\.|$)/i) ||
    hasFile(".eslintrc")
  ) {
    found.push("eslint");
  }

  // Prettier: .prettierrc*, prettier.config.*
  if (hasPrefix(".prettierrc") || hasPattern(/^prettier\.config\./i)) {
    found.push("prettier");
  }

  // Biome: biome.json, biome.jsonc
  if (hasFile("biome.json") || hasFile("biome.jsonc")) {
    found.push("biome");
  }

  // EditorConfig: .editorconfig
  if (hasFile(".editorconfig")) {
    found.push("editorconfig");
  }

  // Ruff: ruff.toml, or pyproject.toml with [tool.ruff]
  if (hasFile("ruff.toml")) {
    found.push("ruff");
  } else if (hasFile("pyproject.toml")) {
    try {
      const content = await readFile(join(projectRoot, "pyproject.toml"), "utf-8");
      if (content.includes("[tool.ruff]")) {
        found.push("ruff");
      }
    } catch { /* unreadable — skip */ }
  }

  return found.length > 0 ? found : null;
}

// ── Key Dependency Extraction ─────────────────────────────────────────────────

async function detectKeyDependencies(projectRoot: string): Promise<DependencyInfo[] | null> {
  try {
    const pkg = JSON.parse(await readFile(join(projectRoot, "package.json"), "utf-8"));
    const allDeps: Record<string, string> = {
      ...pkg.dependencies,
      ...pkg.devDependencies,
    };

    const result: DependencyInfo[] = [];
    const seen = new Set<string>();

    for (const [depName, version] of Object.entries(allDeps)) {
      for (const pattern of Object.keys(DEPENDENCY_MAP)) {
        if ((depName === pattern || depName.includes(pattern)) && !seen.has(depName)) {
          seen.add(depName);
          result.push({ name: depName, version: String(version), detected_from: "package.json" });
        }
      }
    }

    return result.length > 0 ? result : null;
  } catch {
    return null;
  }
}

// ── Purpose & Name Detection ──────────────────────────────────────────────────

async function detectPurpose(projectRoot: string): Promise<string | null> {
  // Try README.md first: first non-empty, non-heading line (truncated to 200 chars)
  const readmePath = join(projectRoot, "README.md");
  if (existsSync(readmePath)) {
    try {
      const content = await readFile(readmePath, "utf-8");
      for (const line of content.split("\n")) {
        const trimmed = line.trim();
        if (trimmed && !trimmed.startsWith("#")) {
          return trimmed.slice(0, 200);
        }
      }
    } catch { /* unreadable — fall through */ }
  }

  // Fallback: package.json description
  try {
    const pkg = JSON.parse(await readFile(join(projectRoot, "package.json"), "utf-8"));
    if (pkg.description) return String(pkg.description).slice(0, 200);
  } catch { /* no package.json */ }

  return null;
}

async function detectName(projectRoot: string): Promise<string> {
  try {
    const pkg = JSON.parse(await readFile(join(projectRoot, "package.json"), "utf-8"));
    if (pkg.name) return String(pkg.name);
  } catch { /* no package.json */ }

  // Fallback: last segment of projectRoot
  return projectRoot.split(/[/\\]/).filter(Boolean).pop() ?? "unknown";
}

// ── Main Analyzer ─────────────────────────────────────────────────────────────

/** Analyzes the project root to detect tech stack, commands, purpose, linters, and key dependencies.
 *  Reads package.json, tsconfig.json, pyproject.toml, README.md, and linter configs.
 *  Upserts result into project_meta table. Returns the analysis. */
export async function analyzeProject(
  db: BetterSqlite3.Database,
  projectRoot: string,
): Promise<ProjectAnalysis> {
  const [name, purpose, techStack, commands, linterDetected, keyDependencies] =
    await Promise.all([
      detectName(projectRoot),
      detectPurpose(projectRoot),
      detectTechStack(projectRoot),
      detectCommands(projectRoot),
      detectLinters(projectRoot),
      detectKeyDependencies(projectRoot),
    ]);

  const analysis: ProjectAnalysis = {
    name,
    purpose,
    techStack,
    buildCommand: commands.build,
    testCommand: commands.test,
    lintCommand: commands.lint,
    linterDetected,
    keyDependencies,
  };

  logger.info("project-analyzer", "project analysis complete", {
    name,
    tech_stack: techStack,
    build_command: commands.build,
    test_command: commands.test,
    lint_command: commands.lint,
    linters_detected: linterDetected,
    key_dependencies_count: keyDependencies?.length ?? 0,
    has_purpose: Boolean(purpose),
  });

  // Upsert into project_meta (singleton row, id = 1)
  db.prepare(`
    INSERT INTO project_meta
      (id, name, root_path, tech_stack, build_command, test_command, lint_command,
       project_purpose, linter_detected, key_dependencies, updated_at)
    VALUES
      (1, ?, ?, ?, ?, ?, ?, ?, ?, ?, datetime('now'))
    ON CONFLICT(id) DO UPDATE SET
      name            = excluded.name,
      root_path       = excluded.root_path,
      tech_stack      = excluded.tech_stack,
      build_command   = excluded.build_command,
      test_command    = excluded.test_command,
      lint_command    = excluded.lint_command,
      project_purpose = excluded.project_purpose,
      linter_detected = excluded.linter_detected,
      key_dependencies = excluded.key_dependencies,
      updated_at      = excluded.updated_at
  `).run(
    name,
    projectRoot,
    JSON.stringify(techStack),
    commands.build,
    commands.test,
    commands.lint,
    purpose,
    linterDetected ? JSON.stringify(linterDetected) : null,
    keyDependencies ? JSON.stringify(keyDependencies) : null,
  );

  return analysis;
}
