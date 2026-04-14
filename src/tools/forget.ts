import { getDatabase, getProjectRoot } from "../db/connection.js";
import { ForgetInputSchema } from "../schemas.js";
import { generateClaudeMd } from "../generator/claude-md.js";
import { logger } from "../utils/logger.js";
import { OptimaError } from "../types.js";
import type { ForgetOutput } from "../types.js";

export async function handleForget(params: unknown): Promise<ForgetOutput> {
  const input = ForgetInputSchema.parse(params);
  const db = getDatabase();
  const projectRoot = getProjectRoot();

  let deleted = false;
  let deletedFrom: string | null = null;

  // Try gotchas first
  const gotcha = db.prepare("SELECT id FROM gotchas WHERE id = ?").get(input.memory_id) as { id: number } | undefined;
  if (gotcha) {
    db.prepare("DELETE FROM gotchas WHERE id = ?").run(input.memory_id);
    deleted = true;
    deletedFrom = "gotchas";
    logger.info("forget", "gotcha deleted", { id: input.memory_id, reason: input.reason });
  }

  // Try rules
  if (!deleted) {
    const rule = db.prepare("SELECT id FROM rules WHERE id = ?").get(input.memory_id) as { id: number } | undefined;
    if (rule) {
      db.prepare("DELETE FROM rules WHERE id = ?").run(input.memory_id);
      deleted = true;
      deletedFrom = "rules";
      logger.info("forget", "rule deleted", { id: input.memory_id, reason: input.reason });
    }
  }

  // Try task_outcomes
  if (!deleted) {
    const task = db.prepare("SELECT id FROM task_outcomes WHERE id = ?").get(input.memory_id) as { id: number } | undefined;
    if (task) {
      db.prepare("DELETE FROM task_outcomes WHERE id = ?").run(input.memory_id);
      deleted = true;
      deletedFrom = "task_outcomes";
      logger.info("forget", "task outcome deleted", { id: input.memory_id, reason: input.reason });
    }
  }

  if (!deleted) {
    throw new OptimaError("INVALID_INPUT", `Memory ${input.memory_id} not found in gotchas, rules, or task_outcomes`);
  }

  // Regenerate CLAUDE.md since a memory was removed
  const { written: claudeMdRegenerated, instructionCount } = await generateClaudeMd(db, projectRoot);

  logger.info("forget", "memory forgotten", {
    id: input.memory_id,
    table: deletedFrom,
    claude_md_regenerated: claudeMdRegenerated,
  });

  // Count remaining
  const totalMemories = db.prepare(
    `SELECT
       (SELECT COUNT(*) FROM gotchas) +
       (SELECT COUNT(*) FROM rules) +
       (SELECT COUNT(*) FROM task_outcomes) AS total`,
  ).get() as { total: number };

  return {
    deleted: true,
    deleted_from: deletedFrom!,
    memory_id: input.memory_id,
    total_memories: totalMemories.total,
    claude_md_regenerated: claudeMdRegenerated,
    claude_md_instruction_count: instructionCount,
  };
}
