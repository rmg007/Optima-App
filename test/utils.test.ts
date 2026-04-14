import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, writeFileSync, rmSync, existsSync } from "node:fs";
import { join, resolve } from "node:path";
import { tmpdir } from "node:os";
import { sha256 } from "../src/utils/hasher.js";
import {
  normalizePath,
  validatePathInRoot,
  resolveAndValidate,
  isSymlink,
  buildIgnoreFilter,
  directoryMatches,
} from "../src/utils/paths.js";
import { OptimaError } from "../src/types.js";

// ── sha256 ────────────────────────────────────────────────────────────────────

describe("sha256", () => {
  it("returns a 64-char hex string", () => {
    const hash = sha256("hello");
    expect(hash).toHaveLength(64);
    expect(hash).toMatch(/^[0-9a-f]{64}$/);
  });

  it("is deterministic", () => {
    expect(sha256("test")).toBe(sha256("test"));
  });

  it("differs for different inputs", () => {
    expect(sha256("a")).not.toBe(sha256("b"));
  });

  it("accepts a Buffer", () => {
    const fromStr = sha256("hello");
    const fromBuf = sha256(Buffer.from("hello", "utf-8"));
    expect(fromStr).toBe(fromBuf);
  });

  it("known SHA-256: empty string", () => {
    expect(sha256("")).toBe(
      "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
    );
  });
});

// ── normalizePath ─────────────────────────────────────────────────────────────

describe("normalizePath", () => {
  it("converts backslashes to forward slashes", () => {
    expect(normalizePath("C:\\foo\\bar\\baz.ts")).toBe("C:/foo/bar/baz.ts");
  });

  it("leaves forward-slash paths unchanged", () => {
    expect(normalizePath("/usr/local/bin")).toBe("/usr/local/bin");
  });

  it("handles mixed separators", () => {
    expect(normalizePath("foo\\bar/baz")).toBe("foo/bar/baz");
  });

  it("handles empty string", () => {
    expect(normalizePath("")).toBe("");
  });
});

// ── validatePathInRoot ────────────────────────────────────────────────────────

describe("validatePathInRoot", () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = join(tmpdir(), `optima-test-${Date.now()}`);
    mkdirSync(tmpRoot, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("accepts a path inside root", () => {
    const inside = join(tmpRoot, "src", "foo.ts");
    expect(() => validatePathInRoot(inside, tmpRoot)).not.toThrow();
  });

  it("accepts the root itself", () => {
    expect(() => validatePathInRoot(tmpRoot, tmpRoot)).not.toThrow();
  });

  it("throws PATH_NOT_FOUND for path traversal", () => {
    const outside = resolve(tmpRoot, "..", "other");
    expect(() => validatePathInRoot(outside, tmpRoot)).toThrow(OptimaError);
    try {
      validatePathInRoot(outside, tmpRoot);
    } catch (e) {
      expect((e as OptimaError).code).toBe("PATH_NOT_FOUND");
    }
  });

  it("does not match a sibling directory with shared prefix", () => {
    // tmpRoot = /tmp/abc — must NOT match /tmp/abc-evil
    const sibling = tmpRoot + "-evil";
    expect(() => validatePathInRoot(sibling, tmpRoot)).toThrow(OptimaError);
  });
});

// ── resolveAndValidate ────────────────────────────────────────────────────────

describe("resolveAndValidate", () => {
  let tmpRoot: string;
  let existingFile: string;

  beforeEach(() => {
    tmpRoot = join(tmpdir(), `optima-test-${Date.now()}`);
    mkdirSync(tmpRoot, { recursive: true });
    existingFile = join(tmpRoot, "file.ts");
    writeFileSync(existingFile, "export const x = 1;");
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("resolves a relative path and returns forward-slash path", () => {
    const result = resolveAndValidate("file.ts", tmpRoot);
    expect(result).toContain("file.ts");
    expect(result).not.toContain("\\");
  });

  it("throws PATH_NOT_FOUND for non-existent path", () => {
    expect(() => resolveAndValidate("missing.ts", tmpRoot)).toThrow(OptimaError);
    try {
      resolveAndValidate("missing.ts", tmpRoot);
    } catch (e) {
      expect((e as OptimaError).code).toBe("PATH_NOT_FOUND");
    }
  });

  it("throws PATH_NOT_FOUND for traversal even if path exists", () => {
    // Attempt to escape root via ../
    expect(() => resolveAndValidate("../../etc/passwd", tmpRoot)).toThrow(OptimaError);
  });
});

// ── isSymlink ─────────────────────────────────────────────────────────────────

describe("isSymlink", () => {
  it("returns false for a regular file", () => {
    const tmpFile = join(tmpdir(), `optima-symtest-${Date.now()}.ts`);
    writeFileSync(tmpFile, "x");
    expect(isSymlink(tmpFile)).toBe(false);
    rmSync(tmpFile, { force: true });
  });

  it("returns false for a non-existent path", () => {
    expect(isSymlink("/this/does/not/exist/ever.ts")).toBe(false);
  });
});

// ── buildIgnoreFilter ─────────────────────────────────────────────────────────

describe("buildIgnoreFilter", () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = join(tmpdir(), `optima-test-${Date.now()}`);
    mkdirSync(tmpRoot, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  it("always ignores .optima/", () => {
    const ig = buildIgnoreFilter(tmpRoot);
    expect(ig.ignores(".optima/foo")).toBe(true);
  });

  it("always ignores node_modules/", () => {
    const ig = buildIgnoreFilter(tmpRoot);
    expect(ig.ignores("node_modules/some-pkg/index.js")).toBe(true);
  });

  it("always ignores .git/", () => {
    const ig = buildIgnoreFilter(tmpRoot);
    expect(ig.ignores(".git/HEAD")).toBe(true);
  });

  it("reads .gitignore and ignores matching files", () => {
    writeFileSync(join(tmpRoot, ".gitignore"), "*.log\nbuild/\n");
    const ig = buildIgnoreFilter(tmpRoot);
    expect(ig.ignores("app.log")).toBe(true);
    expect(ig.ignores("build/output.js")).toBe(true);
    expect(ig.ignores("src/index.ts")).toBe(false);
  });

  it("works without a .gitignore", () => {
    // No .gitignore in tmpRoot
    const ig = buildIgnoreFilter(tmpRoot);
    expect(ig.ignores("src/index.ts")).toBe(false);
  });
});

// ── directoryMatches ──────────────────────────────────────────────────────────

describe("directoryMatches", () => {
  it("matches exact path", () => {
    expect(directoryMatches("src/api", "src/api")).toBe(true);
  });

  it("matches child path", () => {
    expect(directoryMatches("src/api/routes/user.ts", "src/api")).toBe(true);
  });

  it("does NOT match sibling with shared prefix", () => {
    expect(directoryMatches("src/api-v2/routes", "src/api")).toBe(false);
  });

  it("does NOT match partial directory name", () => {
    expect(directoryMatches("src/apigateway/index.ts", "src/api")).toBe(false);
  });

  it("handles trailing slashes gracefully", () => {
    expect(directoryMatches("src/api/foo", "src/api/")).toBe(true);
    expect(directoryMatches("src/api/", "src/api")).toBe(true);
  });

  it("returns false when candidate is deeper than requested", () => {
    expect(directoryMatches("src/api", "src/api/routes")).toBe(false);
  });
});
