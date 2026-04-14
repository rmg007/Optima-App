import type BetterSqlite3 from "better-sqlite3";
import { migration as migration001 } from "./001_initial.js";
import { migration as migration002 } from "./002_fts5.js";
import { migration as migration003 } from "./003_security_findings_unique.js";
import { migration as migration004 } from "./004_edit_events.js";

export interface Migration {
  version: number;
  description: string;
  up(db: BetterSqlite3.Database): void;
}

// Ordered migration list — add new migrations at the end only.
export const migrations: Migration[] = [
  migration001,
  migration002,
  migration003,
  migration004,
];
