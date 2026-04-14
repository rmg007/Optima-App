import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { sanitizeError, normalizeError } from "../src/memory/error-normalizer.js";
import { sha256 } from "../src/utils/hasher.js";

// Load frozen test dataset
const datasetPath = resolve(
  __dirname,
  "../../Optima_Documentations_Only/test_fixtures/error_normalization_dataset.json"
);

interface TestCase {
  id: string;
  description: string;
  input: string;
  afterSanitize: string;
  afterNormalize: string;
  notes?: string;
}

const dataset = JSON.parse(readFileSync(datasetPath, "utf-8")) as {
  testCases: TestCase[];
};

// ── Frozen dataset — sanitizeError ────────────────────────────────────────────

describe("sanitizeError — frozen dataset", () => {
  for (const tc of dataset.testCases) {
    it(`${tc.id}: ${tc.description}`, () => {
      expect(sanitizeError(tc.input)).toBe(tc.afterSanitize);
    });
  }
});

// ── Frozen dataset — normalizeError(sanitizeError(input)) ─────────────────────

describe("normalizeError pipeline — frozen dataset", () => {
  for (const tc of dataset.testCases) {
    it(`${tc.id}: ${tc.description}`, () => {
      const sanitized = sanitizeError(tc.input);
      const normalized = normalizeError(sanitized);
      expect(normalized).toBe(tc.afterNormalize);
    });
  }
});

// ── Deduplication — equivalent errors produce same hash ──────────────────────

describe("hash deduplication", () => {
  it("EN-008 invariant: two ENOENT errors with different paths → same hash", () => {
    const e1 = "ENOENT: file not found /home/alice/project/src/utils.ts:15:3";
    const e2 = "ENOENT: file not found /home/bob/other/lib/helpers.ts:99:1";
    const h1 = sha256(normalizeError(sanitizeError(e1)));
    const h2 = sha256(normalizeError(sanitizeError(e2)));
    expect(h1).toBe(h2);
  });

  it("different error types produce different hashes", () => {
    const e1 = "TypeError: Cannot read property 'name' of undefined";
    const e2 = "ReferenceError: foo is not defined";
    const h1 = sha256(normalizeError(sanitizeError(e1)));
    const h2 = sha256(normalizeError(sanitizeError(e2)));
    expect(h1).not.toBe(h2);
  });

  it("sanitize runs before normalize — pipeline order enforced", () => {
    // An error with a 40+ char token: if we normalize first, the 40+ pattern
    // would replace it with <secret>. If we sanitize first, it might become
    // <SECRET_REDACTED>. Both sanitize then normalize should produce same result.
    const raw = "Failed to authenticate: sk-proj-abc123xyz456789012345abcdef67890";
    const pipeline = normalizeError(sanitizeError(raw));
    // Sanitize replaces the API key, normalize lowercases
    expect(pipeline).toContain("<api_key_redacted>");
    expect(pipeline).not.toContain("sk-proj");
  });

  it("empty string hashes consistently", () => {
    const h1 = sha256(normalizeError(sanitizeError("")));
    const h2 = sha256(normalizeError(sanitizeError("")));
    expect(h1).toBe(h2);
  });
});

// ── sanitizeError — spot checks ───────────────────────────────────────────────

describe("sanitizeError — spot checks", () => {
  it("AWS key redacted", () => {
    // Split so the source file itself doesn't trigger the scanner
    expect(sanitizeError("Key: " + "AKIA" + "IOSFODNN7EXAMPLE")).toContain("<AWS_KEY_REDACTED>");
  });

  it("GitHub token redacted", () => {
    const token = "ghp_" + "a".repeat(36);
    expect(sanitizeError(`token: ${token}`)).toContain("<GITHUB_TOKEN_REDACTED>");
  });

  it("private key PEM header redacted", () => {
    expect(sanitizeError("-----BEGIN RSA" + " PRIVATE KEY-----")).toContain("<PRIVATE_KEY_REDACTED>");
  });

  it("passes through clean error unchanged", () => {
    const clean = "TypeError: Cannot read property 'name' of undefined";
    expect(sanitizeError(clean)).toBe(clean);
  });

  it("long 40+ char token caught by catch-all", () => {
    const longToken = "a".repeat(40);
    expect(sanitizeError(`token: ${longToken}`)).toContain("<SECRET_REDACTED>");
  });
});

// ── normalizeError — spot checks ─────────────────────────────────────────────

describe("normalizeError — spot checks", () => {
  it("lowercases the string", () => {
    expect(normalizeError("TYPEERROR: Something")).toBe("typeerror: something");
  });

  it("trims whitespace", () => {
    expect(normalizeError("   error here   ")).toBe("error here");
  });

  it("strips Unix path", () => {
    expect(normalizeError("at /home/user/src/index.ts:5:3")).toBe("at <file>:<line>");
  });

  it("strips Windows path with backslashes", () => {
    expect(normalizeError("at C:\\Users\\john\\src\\index.ts:5:3")).toBe("at <file>:<line>");
  });

  it("strips UUID", () => {
    expect(normalizeError("id=550e8400-e29b-41d4-a716-446655440000")).toBe("id=<uuid>");
  });

  it("strips ISO timestamp", () => {
    expect(normalizeError("at 2024-01-15T10:30:00.000Z")).toBe("at <time>");
  });

  it("strips memory address", () => {
    expect(normalizeError("address 0xdeadbeef in lib")).toBe("address <addr> in lib");
  });
});
