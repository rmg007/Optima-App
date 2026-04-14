import { readFile, writeFile, mkdir, stat } from "node:fs/promises";
import { join } from "node:path";
import { existsSync } from "node:fs";
import type BetterSqlite3 from "better-sqlite3";
import { sha256 } from "../utils/hasher.js";
import { getForGeneration as getGotchas } from "../memory/gotcha-ledger.js";
import { getForGeneration as getRules } from "../memory/rules-store.js";
import { logger } from "../utils/logger.js";
import type { GotchaEntry, RuleEntry } from "../types.js";

// ── Marker helpers ────────────────────────────────────────────────────────────

const START = (id: string) => `<!-- OPTIMA:START ${id} -->`;
const END   = (id: string) => `<!-- OPTIMA:END ${id} -->`;
const MARKER_RE = /<!--\s*OPTIMA:(START|END)\s+([\w_]+)\s*-->/g;

/** Replace or append a single section in `doc`. Returns updated doc. */
function mergeSection(doc: string, id: string, body: string): string {
  const s = START(id);
  const e = END(id);
  const si = doc.indexOf(s);
  const ei = doc.indexOf(e);

  if (si !== -1 && ei !== -1 && ei > si) {
    // Both markers present — replace content between them
    return doc.slice(0, si) + s + "\n" + body + "\n" + e + doc.slice(ei + e.length);
  }

  if (si !== -1 && ei === -1) {
    // Orphaned START — replace from START to next OPTIMA marker or EOF
    MARKER_RE.lastIndex = si + s.length;
    const next = MARKER_RE.exec(doc);
    MARKER_RE.lastIndex = 0;
    const cutEnd = next ? next.index : doc.length;
    return doc.slice(0, si) + s + "\n" + body + "\n" + e + "\n" + doc.slice(cutEnd);
  }

  if (si === -1 && ei !== -1) {
    // Orphaned END — delete it and fall through to append
    doc = doc.slice(0, ei) + doc.slice(ei + e.length);
  }

  // No markers — append
  const sep = doc.endsWith("\n") ? "\n" : "\n\n";
  return doc + sep + s + "\n" + body + "\n" + e + "\n";
}

// ── Section content builders ──────────────────────────────────────────────────

interface MetaRow {
  name: string; project_purpose: string | null; tech_stack: string;
  build_command: string | null; test_command: string | null;
  lint_command: string | null; linter_detected: string | null;
  key_dependencies: string | null;
}

function buildProjectOverview(meta: MetaRow): string {
  const lines = ["## Project Overview (Optima-managed)\n"];
  lines.push(`- **Name**: ${meta.name}`);
  if (meta.project_purpose) lines.push(`- **Purpose**: ${meta.project_purpose}`);
  const stack: string[] = JSON.parse(meta.tech_stack);
  if (stack.length) lines.push(`- **Tech Stack**: ${stack.join(", ")}`);
  if (meta.build_command) lines.push(`- **Build**: \`${meta.build_command}\``);
  if (meta.test_command)  lines.push(`- **Test**: \`${meta.test_command}\``);
  if (meta.lint_command)  lines.push(`- **Lint**: \`${meta.lint_command}\``);
  return lines.join("\n");
}

function buildArchitectureRules(rules: RuleEntry[]): string {
  const lines = ["## Architecture Rules (Optima-managed)\n"];
  for (const r of rules) {
    let line = `- **${r.content}**`;
    if (r.rationale) line += ` — ${r.rationale}`;
    if (r.directory) line += ` (scope: \`${r.directory}\`)`;
    lines.push(line);
  }
  return lines.join("\n");
}

function buildKnownGotchas(gotchas: GotchaEntry[]): string {
  const lines = [
    "## Known Gotchas (Optima-managed)\n",
    "These are errors previously encountered and resolved in this project.\n",
  ];
  for (const g of gotchas) {
    let line = `- **\`${g.error_text}\`** → ${g.resolution}`;
    if (g.root_cause) line += ` (Root cause: ${g.root_cause})`;
    if (g.possibly_outdated && g.dependency_version) {
      line += ` **(recorded against ${g.dependency_version} — current version differs, may be outdated)**`;
    }
    const files = g.files.length ? ` (${g.files.join(", ")})` : "";
    line += files;
    lines.push(line);
  }
  return lines.join("\n");
}

function buildPatterns(patterns: RuleEntry[]): string {
  const lines = ["## Code Patterns (Optima-managed)\n"];
  for (const p of patterns) {
    lines.push(`- **${p.content}**`);
    if (p.rationale) {
      lines.push("  ```");
      lines.push(`  ${p.rationale}`);
      lines.push("  ```");
    }
  }
  return lines.join("\n");
}

function buildPreferences(prefs: RuleEntry[]): string {
  const lines = ["## Developer Preferences (Optima-managed)\n"];
  for (const p of prefs) {
    let line = `- ${p.content}`;
    if (p.rationale) line += ` — ${p.rationale}`;
    lines.push(line);
  }
  return lines.join("\n");
}

interface SecurityRow { file: string; line: number; pattern_name: string; severity: string; snippet: string | null; }

function buildSecurityWarnings(findings: SecurityRow[]): string {
  const lines = [
    "## Security Warnings (Optima-managed)\n",
    "Potential secrets or credentials detected in source files. Review and fix these before committing.\n",
  ];
  for (const f of findings) {
    const sev = f.severity.toUpperCase();
    const snip = f.snippet ?? "(no preview)";
    lines.push(`- **${sev}** \`${f.pattern_name}\` in \`${f.file}:${f.line}\` — ${snip}`);
  }
  return lines.join("\n");
}

interface TaskRow { task: string; outcome: string; learnings: string | null; duration_hint: string | null; directory: string | null; }

function buildTaskInsights(tasks: TaskRow[]): string {
  const lines = [
    "## Past Task Insights (Optima-managed)\n",
    "These are outcomes from previous tasks in this project — what worked, what didn't, and how long things took.\n",
  ];
  for (const t of tasks) {
    let line = `- **${t.task}** — ${t.outcome}`;
    if (t.duration_hint) line += ` (${t.duration_hint})`;
    if (t.learnings) line += `\n  *Insight:* ${t.learnings}`;
    if (t.directory) line += ` (scope: \`${t.directory}\`)`;
    lines.push(line);
  }
  return lines.join("\n");
}

// ── Main generator ────────────────────────────────────────────────────────────

export async function generateClaudeMd(
  db: BetterSqlite3.Database,
  projectRoot: string,
): Promise<{ written: boolean; instructionCount: number }> {
  const meta = db.prepare("SELECT * FROM project_meta WHERE id = 1").get() as MetaRow | undefined;
  if (!meta) return { written: false, instructionCount: 0 };

  const linters: string[] | null = meta.linter_detected ? (JSON.parse(meta.linter_detected) as string[]) : null;

  // Build dependency version map for possibly_outdated computation
  const keyDeps: Array<{ name: string; version: string }> =
    meta.key_dependencies ? (JSON.parse(meta.key_dependencies) as Array<{ name: string; version: string }>) : [];
  const depVersionMap = new Map(keyDeps.map((d) => [d.name, d.version]));

  // Fetch and filter data
  let gotchas = getGotchas(db, 10).map((g) => {            // hit_count >= 2
    if (!g.dependency_version) return { ...g, possibly_outdated: false };
    const at = g.dependency_version.lastIndexOf("@");
    if (at <= 0) return { ...g, possibly_outdated: false };
    const depName = g.dependency_version.slice(0, at);
    const stored = g.dependency_version.slice(at + 1);
    const current = depVersionMap.get(depName);
    return { ...g, possibly_outdated: !current || current !== stored };
  });
  let archRules  = getRules(db, "architectural_rule", 10, linters);
  let patterns   = getRules(db, "pattern", 5, linters);
  let prefs      = getRules(db, "preference", 5, linters);
  let taskRows = db.prepare(
    `SELECT task, outcome, learnings, duration_hint, directory FROM task_outcomes
     WHERE learnings IS NOT NULL ORDER BY created_at DESC LIMIT 5`,
  ).all() as TaskRow[];
  const secRows = db.prepare(`
    SELECT fi.path AS file, sf.line, sf.pattern_name, sf.severity, sf.snippet
    FROM security_findings sf JOIN file_index fi ON fi.id = sf.file_id
    WHERE sf.dismissed = 0
    ORDER BY CASE sf.severity WHEN 'critical' THEN 0 WHEN 'high' THEN 1 ELSE 2 END,
             sf.found_at DESC LIMIT 5
  `).all() as SecurityRow[];

  logger.debug("claude-md", "data fetched for generation", {
    gotchas: gotchas.length,
    arch_rules: archRules.length,
    patterns: patterns.length,
    prefs: prefs.length,
    task_rows: taskRows.length,
    security_rows: secRows.length,
  });

  // Instruction budget enforcement (security_warnings exempt)
  const OVERVIEW_COUNT = 5; // ~5 fixed lines in project_overview
  const totalBefore = OVERVIEW_COUNT + archRules.length + gotchas.length + patterns.length + prefs.length + taskRows.length;
  let total = totalBefore;
  while (total > 40) {
    // Trim the largest section first; break ties by order (gotchas → rules → patterns → prefs → tasks)
    const counts = [gotchas.length, archRules.length, patterns.length, prefs.length, taskRows.length];
    const maxLen = Math.max(...counts);
    if (maxLen === 0) break;
    const idx = counts.indexOf(maxLen);
    if (idx === 0)      gotchas   = gotchas.slice(0, -1);
    else if (idx === 1) archRules = archRules.slice(0, -1);
    else if (idx === 2) patterns  = patterns.slice(0, -1);
    else if (idx === 3) prefs     = prefs.slice(0, -1);
    else                taskRows  = taskRows.slice(0, -1);
    total--;
  }

  // Build sections (omit empty ones)
  const sectionMap = new Map<string, string>();
  sectionMap.set("project_overview", buildProjectOverview(meta));
  if (archRules.length)  sectionMap.set("architecture_rules", buildArchitectureRules(archRules));
  if (gotchas.length)    sectionMap.set("known_gotchas",      buildKnownGotchas(gotchas));
  if (patterns.length)   sectionMap.set("patterns",           buildPatterns(patterns));
  if (prefs.length)      sectionMap.set("preferences",        buildPreferences(prefs));
  if (secRows.length)    sectionMap.set("security_warnings",  buildSecurityWarnings(secRows));
  if (taskRows.length)   sectionMap.set("task_insights",      buildTaskInsights(taskRows));

  const claudeMdPath = join(projectRoot, "CLAUDE.md");
  let doc = "";
  let readMtime = 0;
  try {
    readMtime = (await stat(claudeMdPath)).mtimeMs;
    doc = await readFile(claudeMdPath, "utf-8");
  } catch { /* first run — start with empty doc */ }

  // Merge sections into doc
  for (const [id, body] of sectionMap) {
    doc = mergeSection(doc, id, body);
  }

  if (totalBefore > total) {
    logger.debug("claude-md", "instruction budget trimmed", {
      before: totalBefore,
      after: total,
      trimmed: totalBefore - total,
    });
  }

  // Content hash check — skip write if unchanged
  const newHash = sha256(doc);
  const lastLog = db.prepare(
    `SELECT content_hash FROM generation_log WHERE file_path = ? ORDER BY generated_at DESC LIMIT 1`,
  ).get(claudeMdPath) as { content_hash: string } | undefined;
  if (lastLog?.content_hash === newHash) {
    logger.debug("claude-md", "content unchanged — skipping write", { path: claudeMdPath, instruction_count: total });
    return { written: false, instructionCount: total };
  }

  // Concurrent write detection (retry up to 3 times)
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const currentMtime = existsSync(claudeMdPath) ? (await stat(claudeMdPath)).mtimeMs : 0;
      if (attempt > 0 || currentMtime === readMtime) {
        await mkdir(projectRoot, { recursive: true });
        await writeFile(claudeMdPath, doc, "utf-8");
        break;
      }
      // File changed between our read and write — re-read and re-merge
      logger.debug("claude-md", "concurrent write detected — re-reading and re-merging", { attempt });
      readMtime = currentMtime;
      doc = await readFile(claudeMdPath, "utf-8");
      for (const [id, body] of sectionMap) doc = mergeSection(doc, id, body);
    } catch {
      if (attempt === 2) {
        logger.warn("claude-md", "CLAUDE.md concurrent write conflict — skipping after 3 retries", { path: claudeMdPath });
        return { written: false, instructionCount: total };
      }
      await new Promise((r) => setTimeout(r, 100));
    }
  }

  db.prepare(
    `INSERT INTO generation_log (file_path, content_hash, trigger) VALUES (?, ?, ?)`,
  ).run(claudeMdPath, newHash, "memorize");

  logger.info("claude-md", "CLAUDE.md written", {
    path: claudeMdPath,
    instruction_count: total,
    sections: [...sectionMap.keys()],
  });

  return { written: true, instructionCount: total };
}
