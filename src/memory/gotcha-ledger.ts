import type BetterSqlite3 from "better-sqlite3";
import type { GotchaEntry } from "../types.js";
import { logger } from "../utils/logger.js";

// ── Types ─────────────────────────────────────────────────────────────────────

interface GotchaRow {
  id: number;
  error_text: string;
  error_hash: string;
  resolution: string;
  root_cause: string | null;
  dependency_version: string | null;
  files: string;       // JSON-encoded string[]
  directory: string | null;
  hit_count: number;
  created_at: string;
  updated_at: string;
}

function rowToEntry(row: GotchaRow): GotchaEntry {
  return {
    id: row.id,
    error_text: row.error_text,
    resolution: row.resolution,
    root_cause: row.root_cause,
    dependency_version: row.dependency_version,
    possibly_outdated: false, // computed by caller (requires project_meta lookup)
    files: JSON.parse(row.files) as string[],
    directory: row.directory,
    hit_count: row.hit_count,
  };
}

// ── FTS5 helpers ──────────────────────────────────────────────────────────────

/**
 * Sanitize a raw search query into a safe FTS5 MATCH expression.
 * Strips FTS5 special operators, then joins tokens with OR so that
 * documents matching ANY search term are returned (not requiring ALL terms).
 * Throws if no valid tokens remain after sanitization.
 */
function buildFtsQuery(rawQuery: string): string {
  const tokens = rawQuery
    .replace(/['"()\-+*^\\]/g, " ")  // strip FTS5 special operators
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) throw new Error("empty query after sanitization");
  return tokens.join(" OR ");
}

/**
 * Run FTS5 full-text search on gotchas_fts.
 * Returns matching gotcha IDs ordered by FTS5 rank.
 * Gracefully returns [] if query is malformed or produces no tokens.
 */
export function searchGotchasFts(
  db: BetterSqlite3.Database,
  query: string,
  limit: number,
): number[] {
  try {
    const ftsQuery = buildFtsQuery(query);
    const rows = db
      .prepare(
        `SELECT rowid FROM gotchas_fts WHERE gotchas_fts MATCH ? ORDER BY rank LIMIT ?`,
      )
      .all(ftsQuery, limit) as Array<{ rowid: number }>;
    return rows.map((r) => r.rowid);
  } catch (err) {
    logger.warn("gotcha-ledger", "FTS5 query error — falling back to directory-only matching", {
      query,
      error: (err as Error).message,
    });
    return [];
  }
}

// ── findByContext ─────────────────────────────────────────────────────────────

/**
 * Find gotchas matching a directory path (hierarchical prefix match) OR file array overlap.
 * If searchQuery is provided, also runs FTS5 and merges: directory results first,
 * FTS-only results appended, deduped by ID.
 * Increments hit_count for ALL matches (even beyond cap of 10).
 * Returns top 10 sorted by hit_count DESC.
 */
export function findByContext(
  db: BetterSqlite3.Database,
  directoryPath: string,
  filePaths?: string[],
  searchQuery?: string,
): GotchaEntry[] {
  // Normalise: strip trailing slash for comparison, re-add for LIKE prefix check
  const dir = directoryPath.replace(/\/$/, "");

  // Step 1: Find all directory/file-matched IDs
  const directoryRows = db
    .prepare(
      `SELECT * FROM gotchas
       WHERE directory IS NULL
          OR directory = ?
          OR ? LIKE directory || '%'`,
    )
    .all(dir + "/", dir + "/") as GotchaRow[];

  // File-array overlap matching
  let fileMatchIds = new Set<number>();
  if (filePaths && filePaths.length > 0) {
    const placeholders = filePaths.map(() => "?").join(", ");
    const fileRows = db
      .prepare(
        `SELECT DISTINCT g.id FROM gotchas g, json_each(g.files) jf
         WHERE jf.value IN (${placeholders})`,
      )
      .all(...filePaths) as Array<{ id: number }>;
    fileMatchIds = new Set(fileRows.map((r) => r.id));
  }

  const directoryIds = new Set(directoryRows.map((r) => r.id));

  // Combine: rows matched by directory OR files
  const allDirectoryMatchIds = new Set([...directoryIds, ...fileMatchIds]);
  const directoryMatchedRows = new Map<number, GotchaRow>();
  for (const row of directoryRows) {
    directoryMatchedRows.set(row.id, row);
  }
  // Add file-matched rows that aren't already in the directory results
  if (fileMatchIds.size > 0) {
    const extraIds = [...fileMatchIds].filter((id) => !directoryIds.has(id));
    if (extraIds.length > 0) {
      const placeholders = extraIds.map(() => "?").join(", ");
      const extraRows = db
        .prepare(`SELECT * FROM gotchas WHERE id IN (${placeholders})`)
        .all(...extraIds) as GotchaRow[];
      for (const row of extraRows) {
        directoryMatchedRows.set(row.id, row);
      }
    }
  }

  // Step 2: FTS5 merge (if searchQuery provided)
  let ftsOnlyIds: number[] = [];
  if (searchQuery) {
    const ftsIds = searchGotchasFts(db, searchQuery, 10);
    ftsOnlyIds = ftsIds.filter((id) => !allDirectoryMatchIds.has(id));
  }

  // Step 3: Gather ALL matched IDs for hit_count increment
  const allMatchedIds = [...allDirectoryMatchIds, ...ftsOnlyIds];
  if (allMatchedIds.length === 0) return [];

  // Increment hit_count and updated_at for ALL matches
  const updateStmt = db.prepare(
    `UPDATE gotchas SET hit_count = hit_count + 1, updated_at = datetime('now') WHERE id = ?`,
  );
  const incrementAll = db.transaction((ids: number[]) => {
    for (const id of ids) updateStmt.run(id);
  });
  incrementAll(allMatchedIds);
  logger.debug("gotcha-ledger", "hit_count incremented", {
    directory: directoryPath,
    ids_incremented: allMatchedIds.length,
  });

  // Step 4: Build merged result list
  // Directory-matched rows first (sort by hit_count DESC, use pre-increment values for ordering)
  const directoryResultsSorted = [...directoryMatchedRows.values()].sort(
    (a, b) => b.hit_count - a.hit_count,
  );

  // FTS-only rows
  let ftsOnlyRows: GotchaRow[] = [];
  if (ftsOnlyIds.length > 0) {
    const placeholders = ftsOnlyIds.map(() => "?").join(", ");
    ftsOnlyRows = db
      .prepare(`SELECT * FROM gotchas WHERE id IN (${placeholders})`)
      .all(...ftsOnlyIds) as GotchaRow[];
    // Preserve FTS rank order
    const rankMap = new Map(ftsOnlyIds.map((id, i) => [id, i]));
    ftsOnlyRows.sort((a, b) => (rankMap.get(a.id) ?? 0) - (rankMap.get(b.id) ?? 0));
  }

  const merged = [...directoryResultsSorted, ...ftsOnlyRows];

  // Step 5: Cap at 10 for return
  return merged.slice(0, 10).map(rowToEntry);
}

// ── upsertByHash ──────────────────────────────────────────────────────────────

/**
 * Upsert a gotcha by error_hash.
 * If hash exists: update resolution, root_cause, dependency_version, files, updated_at.
 * If not: insert new row.
 * Returns { id, isNew }.
 */
export function upsertByHash(
  db: BetterSqlite3.Database,
  entry: {
    errorText: string;
    errorHash: string;
    resolution: string;
    rootCause: string | null;
    dependencyVersion: string | null;
    files: string[];
    directory: string | null;
    tags: string[];
  },
): { id: number; isNew: boolean } {
  const existing = db
    .prepare(`SELECT id FROM gotchas WHERE error_hash = ?`)
    .get(entry.errorHash) as { id: number } | undefined;

  if (existing) {
    db.prepare(
      `UPDATE gotchas
       SET resolution = ?, root_cause = ?, dependency_version = ?,
           files = ?, hit_count = hit_count + 1, updated_at = datetime('now')
       WHERE id = ?`,
    ).run(
      entry.resolution,
      entry.rootCause,
      entry.dependencyVersion,
      JSON.stringify(entry.files),
      existing.id,
    );
    return { id: existing.id, isNew: false };
  }

  const result = db
    .prepare(
      `INSERT INTO gotchas
         (error_text, error_hash, resolution, root_cause, dependency_version,
          files, directory, tags, hit_count)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1)`,
    )
    .run(
      entry.errorText,
      entry.errorHash,
      entry.resolution,
      entry.rootCause,
      entry.dependencyVersion,
      JSON.stringify(entry.files),
      entry.directory,
      JSON.stringify(entry.tags),
    );
  return { id: result.lastInsertRowid as number, isNew: true };
}

// ── getForGeneration ──────────────────────────────────────────────────────────

/**
 * Get gotchas passing the necessity test for CLAUDE.md generation.
 * Filters: hit_count >= 2. Sorts by hit_count DESC. Caps at limit.
 */
export function getForGeneration(
  db: BetterSqlite3.Database,
  limit: number,
): GotchaEntry[] {
  const rows = db
    .prepare(
      `SELECT * FROM gotchas WHERE hit_count >= 2 ORDER BY hit_count DESC LIMIT ?`,
    )
    .all(limit) as GotchaRow[];
  return rows.map(rowToEntry);
}

// ── Task Outcomes ─────────────────────────────────────────────────────────────

interface TaskOutcomeRow {
  id: number;
  task: string;
  outcome: string;
  learnings: string | null;
  files: string;
  directory: string | null;
  duration_hint: string | null;
  created_at: string;
}

/**
 * Insert a task outcome. Returns the new row ID.
 */
export function insertTaskOutcome(
  db: BetterSqlite3.Database,
  entry: {
    task: string;
    outcome: "success" | "partial" | "abandoned";
    learnings: string | null;
    files: string[];
    directory: string | null;
    durationHint: string | null;
    tags: string[];
  },
): number {
  const result = db
    .prepare(
      `INSERT INTO task_outcomes
         (task, outcome, learnings, files, directory, duration_hint, tags)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      entry.task,
      entry.outcome,
      entry.learnings,
      JSON.stringify(entry.files),
      entry.directory,
      entry.durationHint,
      JSON.stringify(entry.tags),
    );
  return result.lastInsertRowid as number;
}

/**
 * Find task outcomes relevant to a directory path (hierarchical prefix match).
 * Returns outcomes with non-null learnings, sorted by created_at DESC, capped at 5.
 */
export function findTaskOutcomesByContext(
  db: BetterSqlite3.Database,
  directoryPath: string,
): Array<{
  id: number;
  task: string;
  outcome: "success" | "partial" | "abandoned";
  learnings: string | null;
  files: string[];
  directory: string | null;
  duration_hint: string | null;
  created_at: string;
}> {
  const dir = directoryPath.replace(/\/$/, "");
  const rows = db
    .prepare(
      `SELECT * FROM task_outcomes
       WHERE learnings IS NOT NULL
         AND (directory IS NULL OR directory = ? OR ? LIKE directory || '%')
       ORDER BY created_at DESC
       LIMIT 5`,
    )
    .all(dir + "/", dir + "/") as TaskOutcomeRow[];

  return rows.map((row) => ({
    id: row.id,
    task: row.task,
    outcome: row.outcome as "success" | "partial" | "abandoned",
    learnings: row.learnings,
    files: JSON.parse(row.files) as string[],
    directory: row.directory,
    duration_hint: row.duration_hint,
    created_at: row.created_at,
  }));
}

/**
 * Count total rows across gotchas + rules + task_outcomes (for MemorizeOutput).
 */
export function countTotalMemories(db: BetterSqlite3.Database): number {
  const row = db
    .prepare(
      `SELECT
         (SELECT COUNT(*) FROM gotchas) +
         (SELECT COUNT(*) FROM rules) +
         (SELECT COUNT(*) FROM task_outcomes) AS total`,
    )
    .get() as { total: number };
  return row.total;
}
