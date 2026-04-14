/**
 * optima-hook — Claude Code lifecycle hook bridge.
 * Subcommands: prime (SessionStart) | observe (PostToolUse) | reconcile (Stop).
 * Contract: always exits 0, never writes to stdout, shares src/ modules.
 */
import { existsSync, statSync, mkdirSync, writeFileSync } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { join, resolve, dirname } from "node:path";
import { randomUUID } from "node:crypto";
import Database from "better-sqlite3";
import { runMigrations } from "../src/db/migrations.js";
import { hashContent, scanForSecrets, walkProject } from "../src/indexer/file-indexer.js";
import { extractEntities } from "../src/indexer/entity-extractor.js";
import { analyzeProject, findAnalysisRoot } from "../src/indexer/project-analyzer.js";
import { normalizePath } from "../src/utils/paths.js";
import { logger } from "../src/utils/logger.js";
import { insertTaskOutcome } from "../src/memory/gotcha-ledger.js";

interface ParsedArgs {
  subcommand: "prime" | "observe" | "reconcile" | null;
  project: string | null;
  tool: string | null;
  file: string | null;
  logLevel: string | null;
}

function parseArgs(argv: string[]): ParsedArgs {
  const out: ParsedArgs = { subcommand: null, project: null, tool: null, file: null, logLevel: null };
  const sub = argv[2];
  if (sub === "prime" || sub === "observe" || sub === "reconcile") out.subcommand = sub;
  for (let i = 3; i < argv.length; i++) {
    const a = argv[i];
    const next = argv[i + 1];
    if (a === "--project" && next) { out.project = next; i++; }
    else if (a === "--tool" && next) { out.tool = next; i++; }
    else if (a === "--file" && next) { out.file = next; i++; }
    else if (a === "--log-level" && next) { out.logLevel = next; i++; }
  }
  return out;
}

/** Open the project's .optima/optima.db directly. Creates dir + runs migrations. */
function openProjectDb(projectRoot: string): Database.Database {
  const dbDir = join(projectRoot, ".optima");
  const dbPath = join(dbDir, "optima.db");
  try {
    mkdirSync(dbDir, { recursive: true });
    if (!existsSync(join(dbDir, ".gitignore"))) writeFileSync(join(dbDir, ".gitignore"), "*\n");
  } catch { /* sqlite open will surface real problems */ }
  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  runMigrations(db);
  return db;
}

/** SessionStart: lazy re-index only files whose mtime changed since last index. */
async function runPrime(projectRoot: string): Promise<void> {
  const t0 = Date.now();
  const db = openProjectDb(projectRoot);
  try {
    const gitignorePath = join(projectRoot, ".gitignore");
    const files = await walkProject(projectRoot, existsSync(gitignorePath) ? gitignorePath : undefined);
    const existing = db.prepare("SELECT path, mtime_ms FROM file_index").all() as Array<{ path: string; mtime_ms: number }>;
    const existingMap = new Map(existing.map((r) => [r.path, r.mtime_ms]));

    const upsertFile = db.prepare(
      `INSERT INTO file_index (path, mtime_ms, size_bytes, hash, language) VALUES (?,?,?,?,?)
       ON CONFLICT(path) DO UPDATE SET
         mtime_ms = excluded.mtime_ms, size_bytes = excluded.size_bytes,
         hash = excluded.hash, language = excluded.language,
         indexed_at = datetime('now')`,
    );
    const getFileId = db.prepare(`SELECT id FROM file_index WHERE path = ?`);
    const clearEntities = db.prepare(`DELETE FROM entities WHERE file_id = ?`);
    const insertEntity = db.prepare(
      `INSERT INTO entities (file_id, name, kind, line_start, line_end, signature, exported, description)
       VALUES (?,?,?,?,?,?,?,?)`,
    );
    const insertFinding = db.prepare(
      `INSERT OR IGNORE INTO security_findings (file_id, line, pattern_name, severity, snippet) VALUES (?,?,?,?,?)`,
    );

    let changed = 0, skipped = 0;
    for (const rel of files) {
      const full = join(projectRoot, rel);
      let st: Awaited<ReturnType<typeof stat>>;
      try { st = await stat(full); } catch { continue; }
      const mtime = Math.round(st.mtimeMs);
      if (existingMap.get(rel) === mtime) { skipped++; continue; }
      let content: string;
      try { content = await readFile(full, "utf-8"); } catch { continue; }
      const hash = hashContent(content);
      const lang = rel.endsWith(".ts") || rel.endsWith(".tsx") ? "typescript"
        : rel.endsWith(".js") || rel.endsWith(".jsx") ? "javascript" : null;
      upsertFile.run(rel, mtime, st.size, hash, lang);
      const fileId = (getFileId.get(rel) as { id: number } | undefined)?.id;
      if (!fileId) continue;
      clearEntities.run(fileId);
      if (lang === "typescript" || lang === "javascript") {
        try {
          for (const e of extractEntities(content, rel)) {
            insertEntity.run(fileId, e.name, e.kind, e.line, e.line, e.signature, e.exported ? 1 : 0, e.description);
          }
        } catch { /* parser failure */ }
      }
      for (const f of scanForSecrets(content, rel)) {
        insertFinding.run(fileId, f.line, f.patternName, f.severity, f.snippet);
      }
      changed++;
    }

    try {
      await analyzeProject(db, findAnalysisRoot(projectRoot, projectRoot));
    } catch (err) {
      logger.warn("hook.prime", "project analysis failed", {
        error: err instanceof Error ? err.message : String(err),
      });
    }

    logger.info("hook.prime", "prime complete", {
      project: projectRoot, files_changed: changed, files_skipped: skipped,
      files_total: files.length, duration_ms: Date.now() - t0,
    });
  } finally {
    db.close();
  }
}

/** Walk upward from a file path looking for .optima/, package.json, or other project markers. */
function findProjectRootForFile(filePath: string): string {
  let current = resolve(filePath);
  try {
    if (!statSync(current).isDirectory()) current = dirname(current);
  } catch {
    current = dirname(current);
  }
  while (true) {
    if (existsSync(join(current, ".optima"))) return current;
    if (
      existsSync(join(current, "package.json")) ||
      existsSync(join(current, "pyproject.toml")) ||
      existsSync(join(current, "Cargo.toml")) ||
      existsSync(join(current, "go.mod"))
    ) return current;
    const parent = dirname(current);
    if (parent === current) break;
    current = parent;
  }
  return process.cwd();
}

/** PostToolUse: record one edit_events row. */
function runObserve(toolName: string, filePath: string, sessionId: string | null): void {
  const projectRoot = findProjectRootForFile(filePath);
  const db = openProjectDb(projectRoot);
  try {
    const normRoot = normalizePath(projectRoot);
    const normAbs = normalizePath(resolve(filePath));
    const relPath = normAbs.startsWith(normRoot + "/") ? normAbs.slice(normRoot.length + 1) : normAbs;
    const fileRow = db.prepare(`SELECT id FROM file_index WHERE path = ?`).get(relPath) as { id: number } | undefined;
    db.prepare(
      `INSERT INTO edit_events (file_id, path, tool_name, ts_ms, session_id) VALUES (?, ?, ?, ?, ?)`,
    ).run(fileRow?.id ?? null, relPath, toolName, Date.now(), sessionId);
    logger.debug("hook.observe", "edit recorded", {
      tool: toolName, path: relPath, file_id: fileRow?.id ?? null, session_id: sessionId,
    });
  } finally {
    db.close();
  }
}

/** Stop: increment hit_count on overlapping gotchas, insert a task_outcome on heuristic completion. */
function runReconcile(projectRoot: string, sessionId: string | null): void {
  const db = openProjectDb(projectRoot);
  try {
    const twoHoursAgo = Date.now() - 2 * 60 * 60 * 1000;
    const rows = sessionId
      ? db.prepare(`SELECT path, tool_name, ts_ms FROM edit_events WHERE session_id = ? ORDER BY ts_ms DESC`)
          .all(sessionId) as Array<{ path: string; tool_name: string; ts_ms: number }>
      : db.prepare(`SELECT path, tool_name, ts_ms FROM edit_events WHERE ts_ms >= ? ORDER BY ts_ms DESC`)
          .all(twoHoursAgo) as Array<{ path: string; tool_name: string; ts_ms: number }>;

    if (rows.length === 0) {
      logger.debug("hook.reconcile", "no recent edit events — nothing to reconcile", { project: projectRoot });
      return;
    }
    const uniqueFiles = [...new Set(rows.map((r) => r.path))];

    if (uniqueFiles.length > 0) {
      const placeholders = uniqueFiles.map(() => "?").join(", ");
      const matches = db
        .prepare(`SELECT DISTINCT g.id FROM gotchas g, json_each(g.files) jf WHERE jf.value IN (${placeholders})`)
        .all(...uniqueFiles) as Array<{ id: number }>;
      if (matches.length > 0) {
        const update = db.prepare(`UPDATE gotchas SET hit_count = hit_count + 1, updated_at = datetime('now') WHERE id = ?`);
        const tx = db.transaction((ids: number[]) => { for (const id of ids) update.run(id); });
        tx(matches.map((r) => r.id));
        logger.info("hook.reconcile", "incremented gotcha hit_count", {
          gotchas_touched: matches.length, files_edited: uniqueFiles.length,
        });
      }
    }

    if (rows.length >= 3 && uniqueFiles.length >= 2) {
      const primaryDir = longestCommonDirectory(uniqueFiles);
      insertTaskOutcome(db, {
        task: `Session touched ${uniqueFiles.length} files across ${rows.length} edits`,
        outcome: "success",
        learnings: null,
        files: uniqueFiles.slice(0, 20),
        directory: primaryDir,
        durationHint: null,
        tags: ["hook.reconcile"],
      });
      logger.info("hook.reconcile", "task_outcome inserted (heuristic)", {
        files: uniqueFiles.length, edits: rows.length, directory: primaryDir,
      });
    }

    logger.info("hook.reconcile", "reconciliation complete", {
      project: projectRoot, events_seen: rows.length, files_touched: uniqueFiles.length,
    });
  } finally {
    db.close();
  }
}

function longestCommonDirectory(paths: string[]): string | null {
  if (paths.length === 0) return null;
  const segs = paths.map((p) => normalizePath(p).split("/"));
  const first = segs[0];
  if (!first) return null;
  const common: string[] = [];
  for (let i = 0; i < first.length - 1; i++) {
    const segment = first[i];
    if (segment !== undefined && segs.every((s) => s[i] === segment)) common.push(segment);
    else break;
  }
  return common.length > 0 ? common.join("/") : null;
}

async function main(): Promise<void> {
  const args = parseArgs(process.argv);
  if (args.logLevel) process.env.OPTIMA_LOG_LEVEL = args.logLevel;
  const sessionId = process.env.CLAUDE_CODE_SESSION_ID ?? process.env.CLAUDE_SESSION_ID ?? null;

  if (args.subcommand === "prime") {
    await runPrime(args.project ? resolve(args.project) : process.cwd());
  } else if (args.subcommand === "observe") {
    if (!args.tool || !args.file) {
      logger.debug("hook.observe", "missing --tool or --file — skipping", {});
      return;
    }
    runObserve(args.tool, args.file, sessionId ?? randomUUID());
  } else if (args.subcommand === "reconcile") {
    runReconcile(args.project ? resolve(args.project) : process.cwd(), sessionId);
  } else {
    logger.debug("hook.cli", "unknown or missing subcommand — no-op", { argv: process.argv.slice(2) });
  }
}

main()
  .catch((err) => {
    try {
      logger.error("hook.cli", "uncaught error — swallowed to keep exit 0", {
        error: err instanceof Error ? err.message : String(err),
        stack: err instanceof Error ? err.stack : undefined,
      });
    } catch { /* give up silently */ }
  })
  .finally(() => { process.exit(0); });
