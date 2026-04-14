import { describe, it, expect } from "vitest";
import { OptimaError } from "../src/types.js";
import {
  GetContextInputSchema,
  GetContextOutputSchema,
  MemorizeInputSchema,
  MemorizeOutputSchema,
  ReindexInputSchema,
  ReindexOutputSchema,
} from "../src/schemas.js";

describe("OptimaError", () => {
  it("has correct name and code", () => {
    const err = new OptimaError("DB_ERROR", "something went wrong");
    expect(err.name).toBe("OptimaError");
    expect(err.code).toBe("DB_ERROR");
    expect(err.message).toBe("[DB_ERROR] something went wrong");
  });

  it("is instanceof Error", () => {
    expect(new OptimaError("INVALID_INPUT", "bad")).toBeInstanceOf(Error);
  });

  it("stores cause", () => {
    const cause = new Error("root");
    const err = new OptimaError("PARSE_FAILED", "parse error", cause);
    expect(err.cause).toBe(cause);
  });

  it("accepts all error codes", () => {
    const codes = [
      "INDEX_FAILED", "PARSE_FAILED", "DB_ERROR", "INVALID_INPUT",
      "PATH_NOT_FOUND", "GENERATION_FAILED", "HASH_COLLISION", "SCHEMA_MIGRATION_FAILED",
    ] as const;
    for (const code of codes) {
      expect(() => new OptimaError(code, "test")).not.toThrow();
    }
  });
});

describe("GetContextInputSchema", () => {
  it("accepts minimal input", () => {
    expect(() => GetContextInputSchema.parse({ path: "src/" })).not.toThrow();
  });

  it("accepts full input", () => {
    const result = GetContextInputSchema.parse({
      path: "src/api/",
      task_type: "bug_fix",
      search_query: "rate limit exceeded",
    });
    expect(result.task_type).toBe("bug_fix");
    expect(result.search_query).toBe("rate limit exceeded");
  });

  it("rejects empty path", () => {
    expect(() => GetContextInputSchema.parse({ path: "" })).toThrow();
  });

  it("rejects invalid task_type", () => {
    expect(() => GetContextInputSchema.parse({ path: "src/", task_type: "unknown" })).toThrow();
  });

  it("rejects search_query over 200 chars", () => {
    expect(() => GetContextInputSchema.parse({ path: "src/", search_query: "x".repeat(201) })).toThrow();
  });
});

describe("MemorizeInputSchema", () => {
  it("accepts error_fix with required fields", () => {
    const result = MemorizeInputSchema.parse({
      type: "error_fix",
      error: "Cannot read property of undefined",
      resolution: "Add null check",
    });
    expect(result.type).toBe("error_fix");
  });

  it("rejects error_fix missing resolution", () => {
    expect(() => MemorizeInputSchema.parse({ type: "error_fix", error: "err" })).toThrow();
  });

  it("accepts architectural_rule", () => {
    expect(() => MemorizeInputSchema.parse({
      type: "architectural_rule",
      rule: "All routes go through gateway",
    })).not.toThrow();
  });

  it("rejects architectural_rule missing rule", () => {
    expect(() => MemorizeInputSchema.parse({ type: "architectural_rule" })).toThrow();
  });

  it("accepts pattern", () => {
    expect(() => MemorizeInputSchema.parse({ type: "pattern", pattern: "Use Result type" })).not.toThrow();
  });

  it("accepts preference", () => {
    expect(() => MemorizeInputSchema.parse({ type: "preference", preference: "Use tabs" })).not.toThrow();
  });

  it("accepts task_outcome", () => {
    expect(() => MemorizeInputSchema.parse({
      type: "task_outcome",
      task: "Add auth",
      outcome: "success",
    })).not.toThrow();
  });

  it("rejects task_outcome missing outcome", () => {
    expect(() => MemorizeInputSchema.parse({ type: "task_outcome", task: "Do thing" })).toThrow();
  });

  it("rejects rootCause over 500 chars", () => {
    expect(() => MemorizeInputSchema.parse({
      type: "error_fix",
      error: "err",
      resolution: "fix",
      rootCause: "x".repeat(501),
    })).toThrow();
  });

  it("rejects learnings over 1000 chars", () => {
    expect(() => MemorizeInputSchema.parse({
      type: "task_outcome",
      task: "t",
      outcome: "success",
      learnings: "x".repeat(1001),
    })).toThrow();
  });
});

describe("MemorizeOutputSchema", () => {
  it("validates a complete output", () => {
    expect(() => MemorizeOutputSchema.parse({
      stored: true,
      memory_id: "550e8400-e29b-41d4-a716-446655440000",
      total_memories: 5,
      type: "error_fix",
      claude_md_regenerated: true,
      claude_md_instruction_count: 12,
      feedback_rules_written: true,
      duplicate_detected: false,
      duplicate_of: null,
      hit_count_updated: false,
    })).not.toThrow();
  });

  it("rejects non-uuid memory_id", () => {
    expect(() => MemorizeOutputSchema.parse({
      stored: true,
      memory_id: "not-a-uuid",
      total_memories: 1,
      type: "error_fix",
      claude_md_regenerated: false,
      claude_md_instruction_count: 0,
      feedback_rules_written: false,
      duplicate_detected: false,
      duplicate_of: null,
      hit_count_updated: false,
    })).toThrow();
  });
});

describe("ReindexInputSchema", () => {
  it("accepts empty input", () => {
    expect(() => ReindexInputSchema.parse({})).not.toThrow();
  });

  it("accepts path and reason", () => {
    expect(() => ReindexInputSchema.parse({ path: "src/", reason: "branch switch" })).not.toThrow();
  });
});

describe("ReindexOutputSchema", () => {
  it("validates complete output", () => {
    expect(() => ReindexOutputSchema.parse({
      files_indexed: 42,
      entities_found: 150,
      duration_ms: 320,
      total_files_scanned: 50,
      total_entities_found: 150,
      project_analysis_updated: true,
      claude_md_regenerated: true,
      feedback_rules_written: true,
    })).not.toThrow();
  });
});
