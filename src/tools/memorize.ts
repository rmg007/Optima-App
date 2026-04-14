import { randomUUID } from "node:crypto";
import { getDatabase, getProjectRoot } from "../db/connection.js";
import { sanitizeError, normalizeError } from "../memory/error-normalizer.js";
import { upsertByHash, insertTaskOutcome, countTotalMemories } from "../memory/gotcha-ledger.js";
import { insert as insertRule } from "../memory/rules-store.js";
import { generateClaudeMd } from "../generator/claude-md.js";
import { writeFeedbackRules } from "../generator/feedback-rules.js";
import { sha256 } from "../utils/hasher.js";
import { MemorizeInputSchema } from "../schemas.js";
import { logger } from "../utils/logger.js";
import type { MemorizeOutput } from "../types.js";

export async function handleMemorize(params: unknown): Promise<MemorizeOutput> {
  const input = MemorizeInputSchema.parse(params);
  const db = getDatabase();
  const projectRoot = getProjectRoot();

  let storedId: number | null = null;
  let isNew = true;
  let hitCountUpdated = false;

  if (input.type === "error_fix") {
    // Pipeline: sanitize → normalize → hash → upsert
    const sanitized = sanitizeError(input.error!);
    const normalized = normalizeError(sanitized);
    const errorHash = sha256(normalized);

    logger.debug("memorize", "error_fix pipeline", {
      original_length: input.error!.length,
      sanitized_length: sanitized.length,
      normalized_length: normalized.length,
      hash: errorHash.slice(0, 12) + "…", // log prefix only, never full hash for privacy
      directory: input.directory,
    });

    const result = upsertByHash(db, {
      errorText: sanitized,
      errorHash,
      resolution: input.resolution!,
      rootCause: input.rootCause ?? null,
      dependencyVersion: input.dependencyVersion ?? null,
      files: input.files ?? [],
      directory: input.directory ?? null,
      tags: input.tags ?? [],
    });
    storedId = result.id;
    isNew = result.isNew;
    hitCountUpdated = !isNew; // duplicate detected = hit_count incremented in upsertByHash

    if (!isNew) {
      logger.info("memorize", "duplicate error_fix detected — hit count incremented", {
        existing_id: storedId,
        directory: input.directory,
      });
    }
  } else if (
    input.type === "architectural_rule" ||
    input.type === "pattern" ||
    input.type === "preference"
  ) {
    const content =
      input.type === "architectural_rule" ? input.rule!
      : input.type === "pattern" ? input.pattern!
      : input.preference!;
    const rationale =
      input.type === "architectural_rule" ? (input.rationale ?? null)
      : input.type === "pattern" ? (input.example ?? null)
      : null;
    storedId = insertRule(db, {
      type: input.type,
      content,
      rationale,
      directory: input.directory ?? null,
      files: input.files ?? [],
      tags: input.tags ?? [],
    });
    logger.info("memorize", "rule stored", {
      type: input.type,
      id: storedId,
      directory: input.directory ?? "project-wide",
    });
  } else if (input.type === "task_outcome") {
    storedId = insertTaskOutcome(db, {
      task: input.task!,
      outcome: input.outcome!,
      learnings: input.learnings ?? null,
      files: input.files ?? [],
      directory: input.directory ?? null,
      durationHint: input.duration_hint ?? null,
      tags: input.tags ?? [],
    });
    logger.info("memorize", "task outcome stored", {
      id: storedId,
      outcome: input.outcome,
      has_learnings: Boolean(input.learnings),
      directory: input.directory ?? "project-wide",
    });
  }

  const totalMemories = countTotalMemories(db);

  // Trigger CLAUDE.md regeneration after EVERY memorize call
  const { written: claudeMdRegenerated, instructionCount } = await generateClaudeMd(db, projectRoot);
  const feedbackRulesWritten = await writeFeedbackRules(projectRoot);

  logger.debug("memorize", "post-store generation", {
    claude_md_regenerated: claudeMdRegenerated,
    claude_md_instruction_count: instructionCount,
    feedback_rules_written: feedbackRulesWritten,
    total_memories: totalMemories,
  });

  return {
    stored: storedId !== null,
    memory_id: randomUUID(),
    total_memories: totalMemories,
    type: input.type,
    duplicate_detected: !isNew,
    duplicate_of: isNew ? null : storedId,
    hit_count_updated: hitCountUpdated,
    claude_md_regenerated: claudeMdRegenerated,
    claude_md_instruction_count: instructionCount,
    feedback_rules_written: feedbackRulesWritten,
  };
}
