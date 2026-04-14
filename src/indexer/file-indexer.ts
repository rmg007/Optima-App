import { readdir, lstat, readFile } from "node:fs/promises";
import { join } from "node:path";
import ignore from "ignore";
import { createHash } from "node:crypto";
import { logger } from "../utils/logger.js";

// ── Secret Scanning Patterns ─────────────────────────────────
// Run against file content during indexing (step 5a). Results stored
// in security_findings table. NEVER store the matched value — only
// the pattern name, line number, and a redacted snippet.
const SECRET_PATTERNS = [
  { name: "aws_key", pattern: /AKIA[0-9A-Z]{16}/g, severity: "critical" as const },
  { name: "private_key", pattern: /-----BEGIN (?:RSA |EC )?PRIVATE KEY-----/g, severity: "critical" as const },
  { name: "generic_api_key", pattern: /(?:api[_-]?key|apikey)\s*[:=]\s*['"][a-zA-Z0-9_\-]{20,}['"]/gi, severity: "high" as const },
  { name: "jwt", pattern: /eyJ[a-zA-Z0-9_-]+\.eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+/g, severity: "high" as const },
  { name: "connection_string", pattern: /(postgres|mysql|mongodb|redis):\/\/[^\s"']+/gi, severity: "critical" as const },
  { name: "github_token", pattern: /ghp_[a-zA-Z0-9]{36}/g, severity: "critical" as const },
  { name: "generic_secret", pattern: /(?:secret|password|passwd|token)\s*[:=]\s*['"][a-zA-Z0-9_\-]{8,}['"]/gi, severity: "medium" as const },
];

/** Redact a matched secret value for safe storage. NEVER store the raw value. */
function redactSecret(value: string): string {
  if (value.length <= 8) return "****";
  return value.slice(0, 4) + "****" + value.slice(-4);
}

/** Scan file content for secret patterns. Returns findings with redacted snippets. */
export function scanForSecrets(content: string, _filePath: string): Array<{
  line: number;
  patternName: string;
  severity: "critical" | "high" | "medium";
  snippet: string;
}> {
  const findings: Array<{ line: number; patternName: string; severity: "critical" | "high" | "medium"; snippet: string }> = [];

  for (const { name, pattern, severity } of SECRET_PATTERNS) {
    // Reset regex lastIndex for each file
    pattern.lastIndex = 0;
    let match: RegExpExecArray | null;
    while ((match = pattern.exec(content)) !== null) {
      // Find line number from character offset
      const beforeMatch = content.slice(0, match.index);
      const lineNum = beforeMatch.split("\n").length;
      findings.push({
        line: lineNum,
        patternName: name,
        severity,
        snippet: `${name} detected: ${redactSecret(match[0])}`,
      });
    }
  }

  return findings;
}

// Binary file extensions — skip these entirely
const BINARY_EXTENSIONS = new Set([
  ".png", ".jpg", ".jpeg", ".gif", ".ico", ".webp", ".bmp", ".svg",
  ".woff", ".woff2", ".ttf", ".eot", ".otf",
  ".mp3", ".mp4", ".wav", ".ogg", ".webm", ".avi", ".mov",
  ".zip", ".tar", ".gz", ".bz2", ".7z", ".rar",
  ".pdf", ".exe", ".dll", ".so", ".dylib", ".bin",
  ".db", ".sqlite", ".sqlite3",
]);

// Hardcoded exclusions — always skip regardless of .gitignore
const ALWAYS_EXCLUDE = [
  "node_modules", ".git", ".optima", "dist", "build", "out",
  ".env",
  ".env.local", ".env.development", ".env.production", ".env.staging",
  ".env.development.local", ".env.production.local",
  // NOTE: .env.example and .env.template are NOT excluded — they are
  // typically committed and safe to index (they contain placeholder values).
  "**/secrets",           // Matches any secrets/ directory at any depth (per Doc 00 security-sensitive paths)
  ".claude/settings.local.json",
  "CLAUDE.local.md",
];

const CLAUDE_INTERNAL_DIRS = [
  ".claude/session-env", ".claude/projects", ".claude/file-history",
  ".claude/paste-cache", ".claude/image-cache",
];

/**
 * Walk the project directory depth-first, alphabetically.
 * Returns forward-slash relative paths of all indexable files.
 */
export async function walkProject(
  rootPath: string,
  gitignorePath?: string,
): Promise<string[]> {
  // Build ignore filter
  const ig = ignore();
  ALWAYS_EXCLUDE.forEach((p) => ig.add(p));
  if (gitignorePath) {
    try {
      const content = await readFile(gitignorePath, "utf-8");
      ig.add(content);
    } catch { /* no .gitignore — fine */ }
  }

  const results: string[] = [];
  let skippedSymlinks = 0;
  let skippedBinary = 0;
  let skippedIgnored = 0;

  async function walk(dir: string, relativeDir: string): Promise<void> {
    let entries;
    try {
      entries = await readdir(dir, { withFileTypes: true });
    } catch {
      return; // Permission denied or deleted — skip
    }

    // Sort alphabetically for deterministic order
    entries.sort((a, b) => a.name.localeCompare(b.name));

    for (const entry of entries) {
      const relativePath = relativeDir
        ? `${relativeDir}/${entry.name}`
        : entry.name;

      // Check gitignore + hardcoded exclusions
      if (ig.ignores(relativePath)) { skippedIgnored++; continue; }

      // Check Claude Code internal dirs
      if (CLAUDE_INTERNAL_DIRS.some((d) => relativePath.startsWith(d))) continue;

      const fullPath = join(dir, entry.name);

      if (entry.isDirectory()) {
        await walk(fullPath, relativePath);
      } else if (entry.isFile()) {
        // Check symlink
        try {
          const lstats = await lstat(fullPath);
          if (lstats.isSymbolicLink()) { skippedSymlinks++; continue; }
        } catch { continue; }

        // Check binary extension
        const ext = entry.name.substring(entry.name.lastIndexOf(".")).toLowerCase();
        if (BINARY_EXTENSIONS.has(ext)) { skippedBinary++; continue; }

        results.push(relativePath.replace(/\\/g, "/")); // Forward-slash normalize
      }
    }
  }

  await walk(rootPath, "");

  logger.debug("file-indexer", "walk complete", {
    root: rootPath,
    files_found: results.length,
    skipped_ignored: skippedIgnored,
    skipped_binary: skippedBinary,
    skipped_symlinks: skippedSymlinks,
  });

  return results;
}

/** Binary detection fallback: read first 512 bytes and check for null bytes. */
export async function isBinaryFile(filePath: string): Promise<boolean> {
  try {
    const fd = await readFile(filePath, { flag: "r" });
    const sample = fd.subarray(0, 512);
    return sample.includes(0x00);
  } catch { return true; } // Can't read → treat as binary
}

/** SHA-256 hash of file content (UTF-8). */
export function hashContent(content: string): string {
  return createHash("sha256").update(content, "utf-8").digest("hex");
}

// Empty file hash (constant — SHA-256 of empty string)
export const EMPTY_FILE_HASH =
  "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855";
