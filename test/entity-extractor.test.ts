import { describe, it, expect } from "vitest";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { extractEntities } from "../src/indexer/entity-extractor.js";
import type { EntitySummary } from "../src/types.js";

// Load frozen test dataset
const datasetPath = resolve(
  __dirname,
  "../../Optima_Documentations_Only/test_fixtures/entity_extraction_dataset.json"
);

interface TestCase {
  id: string;
  description: string;
  input: string;
  expectedEntities: Array<Partial<EntitySummary>>;
}

const dataset = JSON.parse(readFileSync(datasetPath, "utf-8")) as {
  testCases: TestCase[];
};

const FAKE_FILE = "test/input.ts";

/**
 * Compare extracted entities against expected spec.
 * Only checks fields present in expectedEntities — extra fields (line, file) are ignored.
 */
function matchEntities(
  actual: EntitySummary[],
  expected: Array<Partial<EntitySummary>>
): void {
  expect(actual).toHaveLength(expected.length);
  for (let i = 0; i < expected.length; i++) {
    const exp = expected[i];
    const act = actual[i];
    if (exp.name !== undefined) expect(act.name).toBe(exp.name);
    if (exp.kind !== undefined) expect(act.kind).toBe(exp.kind);
    if (exp.exported !== undefined) expect(act.exported).toBe(exp.exported);
    if ("signature" in exp) expect(act.signature).toBe(exp.signature);
    if ("description" in exp) expect(act.description).toBe(exp.description);
  }
}

describe("extractEntities — frozen dataset", () => {
  for (const tc of dataset.testCases) {
    it(`${tc.id}: ${tc.description}`, () => {
      const actual = extractEntities(tc.input, FAKE_FILE);
      matchEntities(actual, tc.expectedEntities);
    });
  }
});
