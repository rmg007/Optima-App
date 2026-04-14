import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import BetterSqlite3 from "better-sqlite3";
import { runMigrations } from "../src/db/migrations.js";
import {
  findByContext,
  upsertByHash,
  getForGeneration as getGotchasForGeneration,
  insertTaskOutcome,
  findTaskOutcomesByContext,
  countTotalMemories,
} from "../src/memory/gotcha-ledger.js";
import {
  insert as insertRule,
  findByDirectory,
  getForGeneration as getRulesForGeneration,
} from "../src/memory/rules-store.js";

// ── Test DB setup ─────────────────────────────────────────────────────────────

function openTestDb(dir: string): BetterSqlite3.Database {
  const db = new BetterSqlite3(join(dir, "optima.db"));
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");
  runMigrations(db);
  return db;
}

let tmpDir: string;
let db: BetterSqlite3.Database;

beforeEach(() => {
  tmpDir = join(tmpdir(), `optima-mem-test-${Date.now()}`);
  mkdirSync(tmpDir, { recursive: true });
  db = openTestDb(tmpDir);
});

afterEach(() => {
  db.close();
  rmSync(tmpDir, { recursive: true, force: true });
});

// ── Frozen dataset helpers ────────────────────────────────────────────────────

interface GotchaSetupItem {
  id: string;          // symbolic, e.g. "g1"
  error_text: string;
  error_hash: string;
  resolution: string;
  files: string[];
  directory: string | null;
  hit_count: number;
}

interface RuleSetupItem {
  id: string;
  type: string;
  content: string;
  directory: string | null;
  created_at: string;
}

// Insert gotchas from a dataset setup block; return symbolic→real ID map
function insertGotchaSetup(
  testDb: BetterSqlite3.Database,
  items: GotchaSetupItem[],
): Map<string, number> {
  const idMap = new Map<string, number>();
  const stmt = testDb.prepare(
    `INSERT INTO gotchas
       (error_text, error_hash, resolution, root_cause, dependency_version,
        files, directory, tags, hit_count, created_at, updated_at)
     VALUES (?, ?, ?, NULL, NULL, ?, ?, '[]', ?, datetime('now'), datetime('now'))`,
  );
  for (const item of items) {
    const r = stmt.run(
      item.error_text,
      item.error_hash,
      item.resolution,
      JSON.stringify(item.files),
      item.directory,
      item.hit_count,
    );
    idMap.set(item.id, r.lastInsertRowid as number);
  }
  return idMap;
}

// Insert rules from a dataset setup block; return symbolic→real ID map
function insertRuleSetup(
  testDb: BetterSqlite3.Database,
  items: RuleSetupItem[],
): Map<string, number> {
  const idMap = new Map<string, number>();
  const stmt = testDb.prepare(
    `INSERT INTO rules (type, content, rationale, directory, files, tags, created_at, updated_at)
     VALUES (?, ?, NULL, ?, '[]', '[]', ?, datetime('now'))`,
  );
  for (const item of items) {
    const r = stmt.run(item.type, item.content, item.directory, item.created_at);
    idMap.set(item.id, r.lastInsertRowid as number);
  }
  return idMap;
}

// Load frozen datasets
const gotchaDataset = JSON.parse(
  readFileSync(
    resolve(__dirname, "../../Optima_Documentations_Only/test_fixtures/gotcha_retrieval_dataset.json"),
    "utf-8",
  ),
) as { testCases: Array<{ id: string; description: string; setup: GotchaSetupItem[]; query: { directory: string; files?: string[]; search_query?: string }; expectedResult: string[]; expectedHitCountIncrements?: string[]; notes: string }> };

const rulesDataset = JSON.parse(
  readFileSync(
    resolve(__dirname, "../../Optima_Documentations_Only/test_fixtures/directory_scoping_dataset.json"),
    "utf-8",
  ),
) as { testCases: Array<{ id: string; description: string; setup: RuleSetupItem[]; query: { directory: string }; expectedResult: string[]; notes: string }> };

// ── Gotcha retrieval — frozen dataset ─────────────────────────────────────────

describe("findByContext — frozen dataset", () => {
  for (const tc of gotchaDataset.testCases) {
    it(`${tc.id}: ${tc.description}`, () => {
      const idMap = insertGotchaSetup(db, tc.setup);
      const reverseMap = new Map([...idMap.entries()].map(([sym, real]) => [real, sym]));

      const results = findByContext(
        db,
        tc.query.directory,
        tc.query.files,
        tc.query.search_query,
      );

      const symbolicResult = results.map((g) => reverseMap.get(g.id) ?? `unknown(${g.id})`);
      expect(symbolicResult).toEqual(tc.expectedResult);
    });
  }
});

// ── hit_count incremented for ALL matches (GR-010) ──────────────────────────

describe("hit_count tracking", () => {
  it("increments hit_count for all matched gotchas, including those beyond cap", () => {
    const tc = gotchaDataset.testCases.find((t) => t.id === "GR-010")!;
    const idMap = insertGotchaSetup(db, tc.setup);

    findByContext(db, tc.query.directory);

    // All 12 should have hit_count incremented
    const expectedIncrements = tc.expectedHitCountIncrements!;
    const initialCounts = new Map(tc.setup.map((s) => [s.id, s.hit_count]));

    for (const symId of expectedIncrements) {
      const realId = idMap.get(symId)!;
      const row = db.prepare("SELECT hit_count FROM gotchas WHERE id = ?").get(realId) as { hit_count: number };
      expect(row.hit_count).toBe(initialCounts.get(symId)! + 1);
    }
  });
});

// ── upsertByHash ──────────────────────────────────────────────────────────────

describe("upsertByHash", () => {
  it("inserts new gotcha when hash doesn't exist", () => {
    const { id, isNew } = upsertByHash(db, {
      errorText: "Cannot find module './auth'",
      errorHash: "abc123",
      resolution: "Check import path",
      rootCause: null,
      dependencyVersion: null,
      files: ["src/index.ts"],
      directory: "src/",
      tags: [],
    });
    expect(isNew).toBe(true);
    expect(id).toBeGreaterThan(0);
  });

  it("updates existing gotcha when hash already exists", () => {
    const entry = {
      errorText: "DB error",
      errorHash: "dedup-hash",
      resolution: "v1 fix",
      rootCause: null,
      dependencyVersion: null,
      files: [],
      directory: null,
      tags: [],
    };
    const { id: id1, isNew: isNew1 } = upsertByHash(db, entry);
    const { id: id2, isNew: isNew2 } = upsertByHash(db, { ...entry, resolution: "v2 fix" });

    expect(isNew1).toBe(true);
    expect(isNew2).toBe(false);
    expect(id1).toBe(id2);

    const row = db.prepare("SELECT resolution FROM gotchas WHERE id = ?").get(id1) as { resolution: string };
    expect(row.resolution).toBe("v2 fix");
  });

  it("returns correct ID on insert", () => {
    const { id } = upsertByHash(db, {
      errorText: "Test",
      errorHash: "hash-x",
      resolution: "Fix",
      rootCause: null,
      dependencyVersion: null,
      files: [],
      directory: null,
      tags: [],
    });
    const row = db.prepare("SELECT id FROM gotchas WHERE id = ?").get(id) as { id: number } | undefined;
    expect(row).toBeTruthy();
    expect(row!.id).toBe(id);
  });
});

// ── getForGeneration (gotchas) ────────────────────────────────────────────────

describe("getGotchasForGeneration", () => {
  it("only returns gotchas with hit_count >= 2", () => {
    db.prepare(
      `INSERT INTO gotchas (error_text, error_hash, resolution, files, tags, hit_count)
       VALUES ('E1','h1','Fix1','[]','[]',1), ('E2','h2','Fix2','[]','[]',3), ('E3','h3','Fix3','[]','[]',0)`,
    ).run();
    const results = getGotchasForGeneration(db, 10);
    expect(results.length).toBe(1);
    expect(results[0].error_text).toBe("E2");
  });

  it("sorts by hit_count descending", () => {
    db.prepare(
      `INSERT INTO gotchas (error_text, error_hash, resolution, files, tags, hit_count)
       VALUES ('A','h1','F1','[]','[]',5), ('B','h2','F2','[]','[]',2), ('C','h3','F3','[]','[]',10)`,
    ).run();
    const results = getGotchasForGeneration(db, 10);
    expect(results[0].error_text).toBe("C");
    expect(results[1].error_text).toBe("A");
    expect(results[2].error_text).toBe("B");
  });

  it("respects limit", () => {
    for (let i = 0; i < 5; i++) {
      db.prepare(
        `INSERT INTO gotchas (error_text, error_hash, resolution, files, tags, hit_count)
         VALUES ('E${i}','h${i}','F${i}','[]','[]',${i + 2})`,
      ).run();
    }
    const results = getGotchasForGeneration(db, 3);
    expect(results.length).toBe(3);
  });
});

// ── Rules findByDirectory — frozen dataset ────────────────────────────────────

describe("findByDirectory — frozen dataset", () => {
  for (const tc of rulesDataset.testCases) {
    it(`${tc.id}: ${tc.description}`, () => {
      const idMap = insertRuleSetup(db, tc.setup);
      const reverseMap = new Map([...idMap.entries()].map(([sym, real]) => [real, sym]));

      const results = findByDirectory(db, tc.query.directory);
      const symbolicResult = results.map((r) => reverseMap.get(r.id) ?? `unknown(${r.id})`);
      expect(symbolicResult).toEqual(tc.expectedResult);
    });
  }
});

// ── insert (rules) ────────────────────────────────────────────────────────────

describe("insertRule", () => {
  it("inserts rule and returns ID", () => {
    const id = insertRule(db, {
      type: "architectural_rule",
      content: "Always use TypeScript strict mode",
      rationale: "Catch errors at compile time",
      directory: null,
      files: [],
      tags: [],
    });
    expect(id).toBeGreaterThan(0);
    const row = db.prepare("SELECT content FROM rules WHERE id = ?").get(id) as { content: string };
    expect(row.content).toBe("Always use TypeScript strict mode");
  });

  it("stores files and tags as JSON", () => {
    const id = insertRule(db, {
      type: "pattern",
      content: "Use repository pattern for DB access",
      rationale: null,
      directory: "src/",
      files: ["src/db/index.ts"],
      tags: ["db", "pattern"],
    });
    const row = db.prepare("SELECT files, tags FROM rules WHERE id = ?").get(id) as {
      files: string;
      tags: string;
    };
    expect(JSON.parse(row.files)).toEqual(["src/db/index.ts"]);
    expect(JSON.parse(row.tags)).toEqual(["db", "pattern"]);
  });
});

// ── getForGeneration (rules) ──────────────────────────────────────────────────

describe("getRulesForGeneration", () => {
  it("filters by type", () => {
    insertRule(db, { type: "architectural_rule", content: "Rule A", rationale: null, directory: null, files: [], tags: [] });
    insertRule(db, { type: "pattern", content: "Pattern B", rationale: null, directory: null, files: [], tags: [] });
    insertRule(db, { type: "preference", content: "Pref C", rationale: null, directory: null, files: [], tags: [] });

    const rules = getRulesForGeneration(db, "architectural_rule", 10, null);
    expect(rules.length).toBe(1);
    expect(rules[0].content).toBe("Rule A");
  });

  it("excludes linter-style rules when linterDetected is provided", () => {
    insertRule(db, { type: "architectural_rule", content: "Always use semicolons", rationale: null, directory: null, files: [], tags: [] });
    insertRule(db, { type: "architectural_rule", content: "Use dependency injection", rationale: null, directory: null, files: [], tags: [] });

    const withLinter = getRulesForGeneration(db, "architectural_rule", 10, ["eslint"]);
    const withoutLinter = getRulesForGeneration(db, "architectural_rule", 10, null);

    expect(withLinter.length).toBe(1);
    expect(withLinter[0].content).toBe("Use dependency injection");
    expect(withoutLinter.length).toBe(2);
  });

  it("respects limit", () => {
    for (let i = 0; i < 5; i++) {
      insertRule(db, { type: "pattern", content: `Pattern ${i}`, rationale: null, directory: null, files: [], tags: [] });
    }
    expect(getRulesForGeneration(db, "pattern", 3, null).length).toBe(3);
  });
});

// ── Task Outcomes ─────────────────────────────────────────────────────────────

describe("task outcomes", () => {
  it("inserts and retrieves task outcome", () => {
    const id = insertTaskOutcome(db, {
      task: "Implement auth middleware",
      outcome: "success",
      learnings: "Use bcrypt for password hashing",
      files: ["src/auth/middleware.ts"],
      directory: "src/auth/",
      durationHint: "~2h",
      tags: ["auth"],
    });
    expect(id).toBeGreaterThan(0);
  });

  it("findTaskOutcomesByContext returns matching outcomes", () => {
    insertTaskOutcome(db, {
      task: "Fix DB timeout",
      outcome: "success",
      learnings: "Increase connection pool",
      files: [],
      directory: "src/db/",
      durationHint: null,
      tags: [],
    });
    insertTaskOutcome(db, {
      task: "Unrelated task",
      outcome: "success",
      learnings: "Some learning",
      files: [],
      directory: "src/ui/",
      durationHint: null,
      tags: [],
    });

    const results = findTaskOutcomesByContext(db, "src/db/");
    expect(results.length).toBe(1);
    expect(results[0].task).toBe("Fix DB timeout");
  });

  it("excludes outcomes with null learnings", () => {
    insertTaskOutcome(db, {
      task: "Task with no learnings",
      outcome: "abandoned",
      learnings: null,
      files: [],
      directory: null,
      durationHint: null,
      tags: [],
    });
    insertTaskOutcome(db, {
      task: "Task with learnings",
      outcome: "success",
      learnings: "Always validate inputs",
      files: [],
      directory: null,
      durationHint: null,
      tags: [],
    });

    const results = findTaskOutcomesByContext(db, "src/any/");
    expect(results.length).toBe(1);
    expect(results[0].task).toBe("Task with learnings");
  });

  it("caps results at 5", () => {
    for (let i = 0; i < 8; i++) {
      insertTaskOutcome(db, {
        task: `Task ${i}`,
        outcome: "success",
        learnings: `Learning ${i}`,
        files: [],
        directory: null,
        durationHint: null,
        tags: [],
      });
    }
    const results = findTaskOutcomesByContext(db, "src/");
    expect(results.length).toBe(5);
  });

  it("findTaskOutcomesByContext matches project-wide (NULL directory)", () => {
    insertTaskOutcome(db, {
      task: "Global task",
      outcome: "success",
      learnings: "Project-wide insight",
      files: [],
      directory: null,
      durationHint: null,
      tags: [],
    });
    const results = findTaskOutcomesByContext(db, "src/deep/path/");
    expect(results.length).toBe(1);
  });
});

// ── countTotalMemories ────────────────────────────────────────────────────────

describe("countTotalMemories", () => {
  it("counts gotchas + rules + task_outcomes", () => {
    upsertByHash(db, { errorText: "E", errorHash: "h1", resolution: "R", rootCause: null, dependencyVersion: null, files: [], directory: null, tags: [] });
    insertRule(db, { type: "pattern", content: "P", rationale: null, directory: null, files: [], tags: [] });
    insertTaskOutcome(db, { task: "T", outcome: "success", learnings: "L", files: [], directory: null, durationHint: null, tags: [] });

    expect(countTotalMemories(db)).toBe(3);
  });

  it("returns 0 on empty DB", () => {
    expect(countTotalMemories(db)).toBe(0);
  });
});
