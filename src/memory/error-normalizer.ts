/**
 * Error sanitization and normalization pipeline.
 *
 * Pipeline order (enforced): sanitizeError → normalizeError → sha256(normalized) = hash
 *
 * sanitizeError: scrubs sensitive data (API keys, JWTs, bearer tokens, DB URLs)
 *   from the raw error string before any storage.
 * normalizeError: strips variable parts (paths, UUIDs, timestamps, line numbers)
 *   and lowercases — produces a stable string for hash-based deduplication.
 */

import { logger } from "../utils/logger.js";

/**
 * Sanitize raw error text. Runs FIRST — scrubs secrets before storage.
 * The sanitized string is stored in gotchas.error_text verbatim.
 */
export function sanitizeError(error: string): string {
  const originalLen = error.length;
  const result = error
    // Strip Bearer tokens
    .replace(/bearer\s+[\w\-.]+/gi, "bearer <REDACTED>")
    // Strip AWS access key IDs (AKIA prefix, 20 chars — too short for 40+ catch-all)
    .replace(/AKIA[0-9A-Z]{16}/g, "<AWS_KEY_REDACTED>")
    // Strip GitHub tokens (ghp_ prefix)
    .replace(/ghp_[a-zA-Z0-9]{36}/g, "<GITHUB_TOKEN_REDACTED>")
    // Strip API keys (common prefixes: sk-, pk-, api_, key_)
    // Note: charset includes _ and - to match compound key formats like sk-proj-xxx
    .replace(/(?:sk|pk|api|key)[-_][a-zA-Z0-9_-]{20,}/g, "<API_KEY_REDACTED>")
    // Strip private key PEM headers
    .replace(/-----BEGIN (?:RSA |EC )?PRIVATE KEY-----/g, "<PRIVATE_KEY_REDACTED>")
    // Strip database connection strings (postgres and postgresql both matched)
    .replace(/(postgres(?:ql)?|mysql|mongodb|redis):\/\/[^\s"']+/gi, "<DB_URL_REDACTED>")
    // Strip JWTs (three base64url segments separated by dots)
    .replace(/eyJ[a-zA-Z0-9_-]+\.eyJ[a-zA-Z0-9_-]+\.[a-zA-Z0-9_-]+/g, "<JWT_REDACTED>")
    // Strip password/secret/token assignments (values 8+ chars, catches short secrets)
    .replace(/(?:secret|password|passwd|token)\s*[:=]\s*['"]([^'"]{8,})['"]/gi, "<SECRET_REDACTED>")
    // Strip long hex/base64 strings (likely tokens, >=40 chars) — runs LAST
    .replace(/[a-zA-Z0-9_-]{40,}/g, "<SECRET_REDACTED>");
  logger.debug("error-normalizer", "sanitizeError", {
    original_length: originalLen,
    sanitized_length: result.length,
    redactions_applied: result !== error,
  });
  return result;
}

/**
 * Normalize a (pre-sanitized) error string for hash-based deduplication.
 * Strips file paths, line numbers, UUIDs, timestamps, memory addresses.
 * Returns lowercased, trimmed string.
 */
export function normalizeError(error: string): string {
  const result = error
    // Strip Unix paths (/foo/bar.ts)
    .replace(/\/[\w\-./]+\.(ts|js|tsx|jsx)/g, "<file>")
    // Strip Windows paths (C:\foo\bar.ts or C:/foo/bar.ts)
    .replace(/[A-Z]:[\\\/][\w\-.\\/]+\.(ts|js|tsx|jsx)/gi, "<file>")
    // Strip ISO timestamps BEFORE line:col patterns (timestamps contain digit:digit sequences)
    .replace(/\d{4}-\d{2}-\d{2}T[\d:.]+Z?/g, "<time>")
    // Strip line:column references (e.g. :10:5 in stack traces after a file path)
    .replace(/:\d+:\d+/g, ":<line>")
    // Strip standalone line:column references (e.g. "at position 142:7")
    .replace(/\b\d+:\d+\b/g, "<line>")
    // Strip memory addresses
    .replace(/0x[0-9a-f]+/gi, "<addr>")
    // Strip UUIDs
    .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, "<uuid>")
    // Strip bearer tokens (including already-sanitized placeholders like <REDACTED>)
    .replace(/bearer\s+\S+/gi, "<token>")
    // Strip any remaining long secret-like strings (>=40 chars)
    .replace(/[a-zA-Z0-9_-]{40,}/g, "<secret>")
    .trim()
    .toLowerCase();
  logger.debug("error-normalizer", "normalizeError", {
    input_length: error.length,
    normalized_length: result.length,
  });
  return result;
}
