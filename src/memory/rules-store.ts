import type BetterSqlite3 from "better-sqlite3";
import type { RuleEntry } from "../types.js";
import { logger } from "../utils/logger.js";

// ── Types ─────────────────────────────────────────────────────────────────────

interface RuleRow {
  id: number;
  type: string;
  content: string;
  rationale: string | null;
  directory: string | null;
  files: string;
  tags: string;
  created_at: string;
  updated_at: string;
}

function rowToEntry(row: RuleRow): RuleEntry {
  return {
    id: row.id,
    type: row.type as "architectural_rule" | "pattern" | "preference",
    content: row.content,
    rationale: row.rationale,
    directory: row.directory,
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
    .replace(/['"()\-+*^\\]/g, " ")
    .split(/\s+/)
    .filter(Boolean);
  if (tokens.length === 0) throw new Error("empty query after sanitization");
  return tokens.join(" OR ");
}

/**
 * Run FTS5 full-text search on rules_fts.
 * Returns matching rule IDs ordered by FTS5 rank.
 * Gracefully returns [] if query is malformed or produces no tokens.
 */
export function searchRulesFts(
  db: BetterSqlite3.Database,
  query: string,
  limit: number,
): number[] {
  try {
    const ftsQuery = buildFtsQuery(query);
    const rows = db
      .prepare(
        `SELECT rowid FROM rules_fts WHERE rules_fts MATCH ? ORDER BY rank LIMIT ?`,
      )
      .all(ftsQuery, limit) as Array<{ rowid: number }>;
    return rows.map((r) => r.rowid);
  } catch (err) {
    logger.warn("rules-store", "FTS5 query error — falling back to directory-only matching", {
      query,
      error: (err as Error).message,
    });
    return [];
  }
}

// ── insert ────────────────────────────────────────────────────────────────────

/**
 * Insert a new rule (architectural_rule, pattern, or preference). Returns the row id.
 */
export function insert(
  db: BetterSqlite3.Database,
  entry: {
    type: "architectural_rule" | "pattern" | "preference";
    content: string;
    rationale: string | null;
    directory: string | null;
    files: string[];
    tags: string[];
  },
): number {
  const result = db
    .prepare(
      `INSERT INTO rules (type, content, rationale, directory, files, tags)
       VALUES (?, ?, ?, ?, ?, ?)`,
    )
    .run(
      entry.type,
      entry.content,
      entry.rationale,
      entry.directory,
      JSON.stringify(entry.files),
      JSON.stringify(entry.tags),
    );
  return result.lastInsertRowid as number;
}

// ── findByDirectory ───────────────────────────────────────────────────────────

/**
 * Find rules matching a directory path (hierarchical prefix match).
 * Returns project-wide (directory IS NULL) + prefix matches.
 * Ordering: most-specific directory first (longest path DESC),
 * then created_at DESC within the same scope.
 * Optionally appends FTS-only results if searchQuery is provided.
 */
export function findByDirectory(
  db: BetterSqlite3.Database,
  directoryPath: string,
  searchQuery?: string,
): RuleEntry[] {
  const dir = directoryPath.replace(/\/$/, "");

  // Fetch directory-matched rows
  const directoryRows = db
    .prepare(
      `SELECT * FROM rules
       WHERE directory IS NULL
          OR directory = ?
          OR ? LIKE directory || '%'
       ORDER BY
         CASE WHEN directory IS NULL THEN 0 ELSE length(directory) END DESC,
         created_at DESC`,
    )
    .all(dir + "/", dir + "/") as RuleRow[];

  const directoryIds = new Set(directoryRows.map((r) => r.id));

  // FTS merge
  let ftsOnlyRows: RuleRow[] = [];
  if (searchQuery) {
    const ftsIds = searchRulesFts(db, searchQuery, 10);
    const ftsOnlyIds = ftsIds.filter((id) => !directoryIds.has(id));
    if (ftsOnlyIds.length > 0) {
      const placeholders = ftsOnlyIds.map(() => "?").join(", ");
      const rows = db
        .prepare(`SELECT * FROM rules WHERE id IN (${placeholders})`)
        .all(...ftsOnlyIds) as RuleRow[];
      // Preserve FTS rank order
      const rankMap = new Map(ftsOnlyIds.map((id, i) => [id, i]));
      rows.sort((a, b) => (rankMap.get(a.id) ?? 0) - (rankMap.get(b.id) ?? 0));
      ftsOnlyRows = rows;
    }
  }

  return [...directoryRows, ...ftsOnlyRows].map(rowToEntry);
}

// ── getForGeneration ──────────────────────────────────────────────────────────

// Keywords that signal a formatting/style rule (excluded when a linter is present)
const LINTER_STYLE_KEYWORDS = [
  "indent", "whitespace", "spacing", "semicolon", "comma", "quote",
  "trailing", "format", "style", "prettier", "eslint", "lint",
];

function isLinterDuplicate(content: string): boolean {
  const lower = content.toLowerCase();
  return LINTER_STYLE_KEYWORDS.some((kw) => lower.includes(kw));
}

/**
 * Get rules passing the necessity test for CLAUDE.md generation.
 * Filters by type. Excludes linter-style duplicates if linterDetected is provided.
 * Sorts by created_at DESC. Caps at limit per type.
 */
export function getForGeneration(
  db: BetterSqlite3.Database,
  type: "architectural_rule" | "pattern" | "preference",
  limit: number,
  linterDetected: string[] | null,
): RuleEntry[] {
  const rows = db
    .prepare(
      `SELECT * FROM rules WHERE type = ? ORDER BY created_at DESC LIMIT ?`,
    )
    .all(type, limit * 2) as RuleRow[]; // Fetch extra to account for filtered-out items

  const results: RuleEntry[] = [];
  for (const row of rows) {
    if (linterDetected && linterDetected.length > 0 && isLinterDuplicate(row.content)) {
      continue; // Skip style rules — linter handles them
    }
    results.push(rowToEntry(row));
    if (results.length >= limit) break;
  }
  return results;
}
