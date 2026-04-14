import { stat, readFile, writeFile } from "node:fs/promises";
import { join, basename } from "node:path";
import { existsSync } from "node:fs";
import { getDatabase, getProjectRoot } from "../db/connection.js";
import { resolveAndValidate, normalizePath } from "../utils/paths.js";
import { analyzeProject } from "../indexer/project-analyzer.js";
import { walkProject, hashContent, scanForSecrets } from "../indexer/file-indexer.js";
import { extractEntities } from "../indexer/entity-extractor.js";
import { findByContext, findTaskOutcomesByContext } from "../memory/gotcha-ledger.js";
import { findByDirectory } from "../memory/rules-store.js";
import { generateClaudeMd } from "../generator/claude-md.js";
import { writeFeedbackRules } from "../generator/feedback-rules.js";
import { GetContextInputSchema } from "../schemas.js";
import type { GetContextOutput, EntitySummary } from "../types.js";

interface MetaRow {
  name: string; project_purpose: string | null; tech_stack: string;
  build_command: string | null; test_command: string | null; lint_command: string | null;
  linter_detected: string | null; key_dependencies: string | null;
}

interface FileRow {
  id: number; path: string; mtime_ms: number; size_bytes: number;
  hash: string; language: string | null;
}

function detectLanguage(path: string): string | null {
  if (path.endsWith(".ts") || path.endsWith(".tsx")) return "typescript";
  if (path.endsWith(".js") || path.endsWith(".jsx")) return "javascript";
  return null;
}

async function indexFile(
  db: ReturnType<typeof getDatabase>,
  fullPath: string,
  relPath: string,
  mtimeMs: number,
  sizeBytes: number,
  existingId: number | null,
): Promise<void> {
  let content: string;
  try { content = await readFile(fullPath, "utf-8"); } catch { return; }

  const hash = hashContent(content);
  const language = detectLanguage(relPath);
  let fileId: number;

  if (existingId !== null) {
    db.prepare(
      `UPDATE file_index SET mtime_ms=?, size_bytes=?, hash=?, language=?, indexed_at=datetime('now') WHERE id=?`,
    ).run(Math.round(mtimeMs), sizeBytes, hash, language, existingId);
    db.prepare("DELETE FROM entities WHERE file_id=?").run(existingId);
    db.prepare("DELETE FROM security_findings WHERE file_id=?").run(existingId);
    fileId = existingId;
  } else {
    const r = db.prepare(
      `INSERT INTO file_index (path, mtime_ms, size_bytes, hash, language) VALUES (?,?,?,?,?)`,
    ).run(relPath, Math.round(mtimeMs), sizeBytes, hash, language);
    fileId = r.lastInsertRowid as number;
  }

  // Entity extraction (TypeScript/JavaScript only)
  if (language === "typescript" || language === "javascript") {
    try {
      const extracted = extractEntities(content, relPath);
      const stmt = db.prepare(
        `INSERT INTO entities (file_id, name, kind, line_start, line_end, signature, exported, description)
         VALUES (?,?,?,?,?,?,?,?)`,
      );
      for (const e of extracted) {
        stmt.run(fileId, e.name, e.kind, e.line, e.line, e.signature, e.exported ? 1 : 0, e.description);
      }
    } catch { /* parse failure — zero entities, file still indexed */ }
  }

  // Secret scanning
  const findings = scanForSecrets(content, relPath);
  if (findings.length > 0) {
    const findingStmt = db.prepare(
      `INSERT OR IGNORE INTO security_findings (file_id, line, pattern_name, severity, snippet)
       VALUES (?,?,?,?,?)`,
    );
    for (const f of findings) {
      findingStmt.run(fileId, f.line, f.patternName, f.severity, f.snippet);
    }
  }
}

/** Append `.optima/` to root .gitignore if not already present (cold start step g). */
async function appendToGitignore(projectRoot: string): Promise<void> {
  const gitignorePath = join(projectRoot, ".gitignore");
  let existing = "";
  try { existing = await readFile(gitignorePath, "utf-8"); } catch { /* no .gitignore */ }
  const lines = existing.split("\n");
  if (lines.some((l) => l.trim() === ".optima" || l.trim() === ".optima/")) return;
  const sep = existing.length > 0 && !existing.endsWith("\n") ? "\n" : "";
  await writeFile(gitignorePath, existing + sep + ".optima/\n", "utf-8");
}

export async function handleGetContext(params: unknown): Promise<GetContextOutput> {
  const input = GetContextInputSchema.parse(params);
  const db = getDatabase();
  const projectRoot = getProjectRoot();
  const t0 = Date.now();

  // Step 1: Resolve and validate path
  const resolved = resolveAndValidate(input.path, projectRoot);
  const normRoot = normalizePath(projectRoot);
  const normResolved = normalizePath(resolved);
  const relativePath = normResolved === normRoot ? "" : normResolved.slice(normRoot.length + 1);

  // Step 2: Cold start check
  const metaRow = db.prepare("SELECT * FROM project_meta WHERE id = 1").get() as MetaRow | undefined;
  const isColdStart = !metaRow;
  if (isColdStart) {
    await analyzeProject(db, projectRoot);
  }
  const meta = db.prepare("SELECT * FROM project_meta WHERE id = 1").get() as MetaRow;

  // Steps 3-7: File index sync
  const pathExact = relativePath;
  const pathLike = relativePath ? relativePath + "/%" : "%";
  const indexedRows = db.prepare(
    `SELECT * FROM file_index WHERE path = ? OR path LIKE ?`,
  ).all(pathExact, pathLike) as FileRow[];
  const indexedMap = new Map(indexedRows.map((r) => [r.path, r]));

  let filesReindexed = 0;
  let filesRemoved = 0;
  const recentChanges: Array<{ path: string; mtime: number }> = [];

  // Walk filesystem (only if path is a directory)
  let fileStat: Awaited<ReturnType<typeof stat>>;
  try { fileStat = await stat(resolved); } catch { fileStat = null as never; }
  const isDir = fileStat?.isDirectory() ?? false;

  const fsPaths = new Set<string>();
  if (isDir) {
    const gitignorePath = join(projectRoot, ".gitignore");
    const walked = await walkProject(resolved, existsSync(gitignorePath) ? gitignorePath : undefined);
    const prefix = relativePath ? relativePath + "/" : "";
    for (const p of walked) fsPaths.add(prefix + p);
  } else if (relativePath) {
    fsPaths.add(relativePath);
  }

  for (const fsPath of fsPaths) {
    const fullPath = join(projectRoot, fsPath);
    let fstat: Awaited<ReturnType<typeof stat>> | null = null;
    try { fstat = await stat(fullPath); } catch { continue; }

    const indexed = indexedMap.get(fsPath);
    indexedMap.delete(fsPath); // mark as seen

    if (indexed && indexed.mtime_ms === Math.round(fstat.mtimeMs)) continue; // fresh

    await indexFile(db, fullPath, fsPath, fstat.mtimeMs, fstat.size, indexed?.id ?? null);
    filesReindexed++;
    recentChanges.push({ path: fsPath, mtime: fstat.mtimeMs });
  }

  // Remaining in indexedMap = deleted from disk
  for (const [, row] of indexedMap) {
    db.prepare("DELETE FROM file_index WHERE id = ?").run(row.id);
    filesRemoved++;
  }

  // Steps 8-9: Gotchas, rules, task outcomes
  const dirQuery = relativePath ? relativePath + "/" : "";
  const gotchas = findByContext(db, dirQuery, undefined, input.search_query);
  const rules = findByDirectory(db, dirQuery, input.search_query);
  const taskInsights = findTaskOutcomesByContext(db, dirQuery);

  // Step 9b: Security findings
  const secRows = db.prepare(`
    SELECT sf.id, fi.path AS file, sf.line, sf.pattern_name, sf.severity, sf.snippet, sf.dismissed
    FROM security_findings sf
    JOIN file_index fi ON fi.id = sf.file_id
    WHERE sf.dismissed = 0 AND (fi.path = ? OR fi.path LIKE ?)
    ORDER BY CASE sf.severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 ELSE 2 END,
             sf.found_at DESC LIMIT 10
  `).all(pathExact, pathLike) as Array<{
    id: number; file: string; line: number; pattern_name: string;
    severity: string; snippet: string | null; dismissed: number;
  }>;

  // Entity query
  const entityRows = db.prepare(`
    SELECT e.name, e.kind, fi.path AS file, e.line_start AS line,
           e.signature, e.exported, e.description
    FROM entities e JOIN file_index fi ON fi.id = e.file_id
    WHERE fi.path = ? OR fi.path LIKE ?
  `).all(pathExact, pathLike) as Array<{
    name: string; kind: string; file: string; line: number;
    signature: string | null; exported: number; description: string | null;
  }>;

  const entities: EntitySummary[] = entityRows.map((r) => ({
    name: r.name, kind: r.kind as EntitySummary["kind"], file: r.file, line: r.line,
    signature: r.signature, exported: Boolean(r.exported), description: r.description,
  }));

  const keyFilesRows = db.prepare(
    `SELECT path FROM file_index WHERE path = ? OR path LIKE ? ORDER BY path`,
  ).all(pathExact, pathLike) as Array<{ path: string }>;

  // Directory description (pure string concat, no LLM)
  const dirName = relativePath ? basename(relativePath) : basename(projectRoot);
  let description: string;
  const readmePath = join(resolved, "README.md");
  if (isDir && existsSync(readmePath)) {
    try {
      const lines = (await readFile(readmePath, "utf-8")).split("\n");
      const first = lines.find((l) => l.trim() && !l.trim().startsWith("#"));
      description = first ? first.trim().slice(0, 200) : `${dirName} directory`;
    } catch { description = `${dirName} directory`; }
  } else if (meta.project_purpose) {
    description = `${dirName} — part of ${meta.project_purpose}`;
  } else {
    description = `${dirName} directory`;
  }

  // possibly_outdated for gotchas
  const keyDeps: Array<{ name: string; version: string; detected_from: string }> =
    meta.key_dependencies ? (JSON.parse(meta.key_dependencies) as typeof keyDeps) : [];
  const depVersionMap = new Map(keyDeps.map((d) => [d.name, d.version]));

  const gotchasOut = gotchas.map((g) => {
    if (!g.dependency_version) return { ...g, possibly_outdated: false };
    const at = g.dependency_version.lastIndexOf("@");
    if (at <= 0) return { ...g, possibly_outdated: false };
    const depName = g.dependency_version.slice(0, at);
    const stored = g.dependency_version.slice(at + 1);
    const current = depVersionMap.get(depName);
    return { ...g, possibly_outdated: !current || current !== stored };
  });

  // Cold start bootstrap steps e, f, g (Doc 01 §3)
  if (isColdStart) {
    await writeFeedbackRules(projectRoot);
    await generateClaudeMd(db, projectRoot);
    await appendToGitignore(projectRoot);
  }

  return {
    project: {
      name: meta.name,
      purpose: meta.project_purpose,
      tech_stack: JSON.parse(meta.tech_stack) as string[],
      linter_detected: meta.linter_detected ? (JSON.parse(meta.linter_detected) as string[]) : null,
      build_command: meta.build_command,
      test_command: meta.test_command,
      lint_command: meta.lint_command,
    },
    directory_context: {
      path: relativePath || ".",
      description,
      key_files: keyFilesRows.map((r) => r.path),
      entities,
    },
    gotchas: gotchasOut,
    architectural_rules: rules,
    task_insights: taskInsights,
    security_warnings: secRows.map((r) => ({
      id: r.id, file: r.file, line: r.line, pattern_name: r.pattern_name,
      severity: r.severity as "critical" | "high" | "medium",
      snippet: r.snippet, dismissed: Boolean(r.dismissed),
    })),
    recent_changes: recentChanges.sort((a, b) => b.mtime - a.mtime).slice(0, 20).map((r) => r.path),
    dependency_context: { key_dependencies: keyDeps },
    files_reindexed: filesReindexed,
    files_removed: filesRemoved,
    reindex_duration_ms: Date.now() - t0,
    is_cold_start: isColdStart,
  };
}
