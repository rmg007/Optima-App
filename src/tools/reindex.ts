import { stat, readFile } from "node:fs/promises";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { getDatabase, getProjectRoot } from "../db/connection.js";
import { resolveAndValidate, normalizePath } from "../utils/paths.js";
import { analyzeProject } from "../indexer/project-analyzer.js";
import { walkProject, hashContent, scanForSecrets } from "../indexer/file-indexer.js";
import { extractEntities } from "../indexer/entity-extractor.js";
import { generateClaudeMd } from "../generator/claude-md.js";
import { writeFeedbackRules } from "../generator/feedback-rules.js";
import { ReindexInputSchema } from "../schemas.js";
import { logger } from "../utils/logger.js";
import type { ReindexOutput } from "../types.js";

function detectLanguage(path: string): string | null {
  if (path.endsWith(".ts") || path.endsWith(".tsx")) return "typescript";
  if (path.endsWith(".js") || path.endsWith(".jsx")) return "javascript";
  return null;
}

export async function handleReindex(params: unknown): Promise<ReindexOutput> {
  const input = ReindexInputSchema.parse(params);
  const db = getDatabase();
  const projectRoot = getProjectRoot();
  const t0 = Date.now();

  // Step 1: Resolve path (default: project root)
  const targetInput = input.path ?? ".";
  const resolved = resolveAndValidate(targetInput, projectRoot);
  const normRoot = normalizePath(projectRoot);
  const normResolved = normalizePath(resolved);
  const relativePath = normResolved === normRoot ? "" : normResolved.slice(normRoot.length + 1);

  logger.info("reindex", "starting reindex", { path: relativePath || "." });

  // Step 2: Delete all file_index entries under the path (cascade deletes entities + findings)
  const pathExact = relativePath;
  const pathLike = relativePath ? relativePath + "/%" : "%";
  const deleted = db.prepare(`DELETE FROM file_index WHERE path = ? OR path LIKE ?`).run(pathExact, pathLike);
  logger.debug("reindex", "cleared stale index", {
    path: relativePath || ".",
    files_deleted: deleted.changes,
  });

  // Step 3: Walk filesystem and index all files
  const gitignorePath = join(projectRoot, ".gitignore");
  const walked = await walkProject(resolved, existsSync(gitignorePath) ? gitignorePath : undefined);
  const prefix = relativePath ? relativePath + "/" : "";

  logger.debug("reindex", "file walk complete", { files_found: walked.length });

  let filesIndexed = 0;
  let entitiesFound = 0;
  let parseFailures = 0;
  const secretsBySeverity: Record<string, number> = {};

  for (const relToResolved of walked) {
    const relPath = prefix + relToResolved;
    const fullPath = join(projectRoot, relPath);

    let fstat: Awaited<ReturnType<typeof stat>> | null = null;
    try { fstat = await stat(fullPath); } catch { continue; }

    let content: string;
    try { content = await readFile(fullPath, "utf-8"); } catch { continue; }

    const hash = hashContent(content);
    const language = detectLanguage(relPath);

    const r = db.prepare(
      `INSERT INTO file_index (path, mtime_ms, size_bytes, hash, language) VALUES (?,?,?,?,?)`,
    ).run(relPath, Math.round(fstat.mtimeMs), fstat.size, hash, language);
    const fileId = r.lastInsertRowid as number;
    filesIndexed++;

    // Entity extraction
    if (language === "typescript" || language === "javascript") {
      try {
        const extracted = extractEntities(content, relPath);
        const stmt = db.prepare(
          `INSERT INTO entities (file_id, name, kind, line_start, line_end, signature, exported, description)
           VALUES (?,?,?,?,?,?,?,?)`,
        );
        for (const e of extracted) {
          stmt.run(fileId, e.name, e.kind, e.line, e.line, e.signature, e.exported ? 1 : 0, e.description);
          entitiesFound++;
        }
        logger.debug("reindex", "entities extracted", { file: relPath, count: extracted.length });
      } catch (err) {
        parseFailures++;
        logger.warn("reindex", "entity extraction failed", {
          file: relPath,
          error: err instanceof Error ? err.message : String(err),
        });
      }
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
        secretsBySeverity[f.severity] = (secretsBySeverity[f.severity] ?? 0) + 1;
        logger.warn("reindex", "secret pattern detected", {
          file: relPath,
          line: f.line,
          pattern: f.patternName,
          severity: f.severity,
          // Never log the snippet or raw value — log only the pattern name
        });
      }
    }
  }

  logger.info("reindex", "indexing complete", {
    files_indexed: filesIndexed,
    entities_found: entitiesFound,
    parse_failures: parseFailures,
    secrets_by_severity: secretsBySeverity,
  });

  // Step 4: Update lastFullIndex
  db.prepare(
    `UPDATE project_meta SET last_full_index = datetime('now') WHERE id = 1`,
  ).run();

  // Step 5: Re-run project analysis
  await analyzeProject(db, projectRoot);

  // Steps 6-7: Regenerate CLAUDE.md and feedback rules
  const { written: claudeMdRegenerated, instructionCount } = await generateClaudeMd(db, projectRoot);
  const feedbackRulesWritten = await writeFeedbackRules(projectRoot);

  const duration = Date.now() - t0;
  logger.info("reindex", "reindex finished", {
    files_indexed: filesIndexed,
    entities_found: entitiesFound,
    claude_md_regenerated: claudeMdRegenerated,
    claude_md_instruction_count: instructionCount,
    feedback_rules_written: feedbackRulesWritten,
    duration_ms: duration,
  });

  return {
    files_indexed: filesIndexed,
    entities_found: entitiesFound,
    duration_ms: duration,
    total_files_scanned: walked.length,
    total_entities_found: entitiesFound,
    project_analysis_updated: true,
    claude_md_regenerated: claudeMdRegenerated,
    feedback_rules_written: feedbackRulesWritten,
  };
}
