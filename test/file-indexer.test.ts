import { describe, it, expect, beforeEach, afterEach } from "vitest";
import { mkdirSync, writeFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { tmpdir } from "node:os";
import {
  walkProject,
  isBinaryFile,
  hashContent,
  scanForSecrets,
  EMPTY_FILE_HASH,
} from "../src/indexer/file-indexer.js";

// ── hashContent / EMPTY_FILE_HASH ────────────────────────────────────────────

describe("hashContent", () => {
  it("matches known SHA-256 of empty string", () => {
    expect(hashContent("")).toBe(EMPTY_FILE_HASH);
  });

  it("is deterministic", () => {
    expect(hashContent("hello world")).toBe(hashContent("hello world"));
  });

  it("differs for different inputs", () => {
    expect(hashContent("a")).not.toBe(hashContent("b"));
  });
});

// ── isBinaryFile ─────────────────────────────────────────────────────────────

describe("isBinaryFile", () => {
  let tmpDir: string;

  beforeEach(() => {
    tmpDir = join(tmpdir(), `optima-fi-test-${Date.now()}`);
    mkdirSync(tmpDir, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpDir, { recursive: true, force: true });
  });

  it("returns false for a text file", async () => {
    const p = join(tmpDir, "text.ts");
    writeFileSync(p, "export const x = 1;");
    expect(await isBinaryFile(p)).toBe(false);
  });

  it("returns true for a file with null bytes", async () => {
    const p = join(tmpDir, "binary.bin");
    writeFileSync(p, Buffer.from([0x00, 0x01, 0x02]));
    expect(await isBinaryFile(p)).toBe(true);
  });

  it("returns true for a non-existent file", async () => {
    expect(await isBinaryFile(join(tmpDir, "missing.bin"))).toBe(true);
  });
});

// ── scanForSecrets ────────────────────────────────────────────────────────────

describe("scanForSecrets", () => {
  it("detects AWS access key", () => {
    // Split so the source file itself doesn't trigger the scanner
    const content = `const key = "${  "AKIA" + "IOSFODNN7EXAMPLE"}";`;
    const findings = scanForSecrets(content, "test.ts");
    expect(findings.some((f) => f.patternName === "aws_key")).toBe(true);
  });

  it("detects private key header", () => {
    const content = "-----BEGIN RSA" + " PRIVATE KEY-----\nMIIE...";
    const findings = scanForSecrets(content, "test.ts");
    expect(findings.some((f) => f.patternName === "private_key")).toBe(true);
  });

  it("detects connection string", () => {
    const content = 'const db = "' + "postgres" + '://user:pass@localhost:5432/mydb";';
    const findings = scanForSecrets(content, "test.ts");
    expect(findings.some((f) => f.patternName === "connection_string")).toBe(true);
  });

  it("detects GitHub token", () => {
    const content = 'const token = "' + "ghp_" + 'abcdefghijklmnopqrstuvwxyz1234567890";';
    const findings = scanForSecrets(content, "test.ts");
    expect(findings.some((f) => f.patternName === "github_token")).toBe(true);
  });

  it("returns no findings for clean content", () => {
    const content = `export function add(a: number, b: number): number { return a + b; }`;
    expect(scanForSecrets(content, "test.ts")).toHaveLength(0);
  });

  it("redacts secret in snippet — does not expose full value", () => {
    const content = `const key = "${  "AKIA" + "IOSFODNN7EXAMPLE"}";`;
    const findings = scanForSecrets(content, "test.ts");
    const awsFindings = findings.filter((f) => f.patternName === "aws_key");
    expect(awsFindings.length).toBeGreaterThan(0);
    // Snippet must not contain the full match
    expect(awsFindings[0].snippet).not.toContain("AKIA" + "IOSFODNN7EXAMPLE");
    // But must contain redaction marker
    expect(awsFindings[0].snippet).toContain("****");
  });

  it("reports correct line number", () => {
    const content = `line1\nline2\nconst key = "${  "AKIA" + "IOSFODNN7EXAMPLE"}";\nline4`;
    const findings = scanForSecrets(content, "test.ts");
    const awsFinding = findings.find((f) => f.patternName === "aws_key");
    expect(awsFinding?.line).toBe(3);
  });
});

// ── walkProject ───────────────────────────────────────────────────────────────

describe("walkProject", () => {
  let tmpRoot: string;

  beforeEach(() => {
    tmpRoot = join(tmpdir(), `optima-walk-test-${Date.now()}`);
    mkdirSync(tmpRoot, { recursive: true });
  });

  afterEach(() => {
    rmSync(tmpRoot, { recursive: true, force: true });
  });

  function createFile(rel: string, content = "x") {
    const full = join(tmpRoot, rel);
    mkdirSync(join(tmpRoot, rel.split("/").slice(0, -1).join("/")), {
      recursive: true,
    });
    writeFileSync(full, content);
  }

  it("returns forward-slash paths", async () => {
    createFile("src/index.ts");
    const files = await walkProject(tmpRoot);
    expect(files.every((f) => !f.includes("\\"))).toBe(true);
  });

  it("finds .ts files recursively", async () => {
    createFile("src/a.ts");
    createFile("src/sub/b.ts");
    const files = await walkProject(tmpRoot);
    expect(files).toContain("src/a.ts");
    expect(files).toContain("src/sub/b.ts");
  });

  it("skips node_modules", async () => {
    createFile("node_modules/pkg/index.js");
    createFile("src/index.ts");
    const files = await walkProject(tmpRoot);
    expect(files.some((f) => f.startsWith("node_modules"))).toBe(false);
    expect(files).toContain("src/index.ts");
  });

  it("skips .git directory", async () => {
    createFile(".git/HEAD", "ref: refs/heads/main");
    const files = await walkProject(tmpRoot);
    expect(files.some((f) => f.startsWith(".git"))).toBe(false);
  });

  it("skips .optima directory", async () => {
    createFile(".optima/data.db");
    const files = await walkProject(tmpRoot);
    expect(files.some((f) => f.startsWith(".optima"))).toBe(false);
  });

  it("skips .env files", async () => {
    createFile(".env", "SECRET=abc");
    createFile(".env.local", "SECRET=abc");
    const files = await walkProject(tmpRoot);
    expect(files.some((f) => f === ".env" || f === ".env.local")).toBe(false);
  });

  it("does NOT skip .env.example", async () => {
    createFile(".env.example", "SECRET=placeholder");
    const files = await walkProject(tmpRoot);
    expect(files).toContain(".env.example");
  });

  it("skips binary extensions", async () => {
    createFile("assets/logo.png", "fakeimg");
    createFile("src/index.ts");
    const files = await walkProject(tmpRoot);
    expect(files.some((f) => f.endsWith(".png"))).toBe(false);
  });

  it("respects .gitignore patterns", async () => {
    writeFileSync(join(tmpRoot, ".gitignore"), "*.log\nbuild/\n");
    createFile("app.log", "log data");
    createFile("build/output.js", "compiled");
    createFile("src/index.ts");
    const files = await walkProject(tmpRoot, join(tmpRoot, ".gitignore"));
    expect(files.some((f) => f.endsWith(".log"))).toBe(false);
    expect(files.some((f) => f.startsWith("build/"))).toBe(false);
    expect(files).toContain("src/index.ts");
  });

  it("returns results in alphabetical order within directories", async () => {
    createFile("src/z.ts");
    createFile("src/a.ts");
    createFile("src/m.ts");
    const files = await walkProject(tmpRoot);
    const srcFiles = files.filter((f) => f.startsWith("src/"));
    expect(srcFiles).toEqual(["src/a.ts", "src/m.ts", "src/z.ts"]);
  });

  it("skips dist and build directories", async () => {
    createFile("dist/index.js", "compiled");
    createFile("build/app.js", "compiled");
    const files = await walkProject(tmpRoot);
    expect(files.some((f) => f.startsWith("dist/") || f.startsWith("build/"))).toBe(false);
  });
});
