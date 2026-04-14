import { writeFile, readFile, mkdir } from "node:fs/promises";
import { join } from "node:path";
import { existsSync } from "node:fs";
import { sha256 } from "../utils/hasher.js";
import { logger } from "../utils/logger.js";

// Slim advisory rules — hooks handle the bulk of the learning loop.
const FEEDBACK_RULES_CONTENT = `---
paths: "**/*"
---

# Optima — Claude Code guidance

Optima is an MCP server that gives Claude Code persistent project memory. Most of the learning loop runs automatically via Claude Code hooks (SessionStart/PostToolUse/Stop). These notes cover the two moments where an explicit tool call still helps.

## When starting work in a directory you haven't touched this session

Call \`optima_get_context\` with the directory path. It returns:
- Directory-scoped entities, gotchas, rules
- Security warnings
- Recent changes
- Task insights from previous sessions

Cold-call cost is <200ms; the context is usually more specific than CLAUDE.md.

## After fixing a non-trivial error

Call \`optima_memorize\` with type \`error_fix\`. Include:
- \`error\`: the error message (key part, not full stack)
- \`resolution\`: what fixed it
- \`files\`: paths modified
- \`directory\`: primary directory

Trivial fixes (typos, obvious renames) don't need memorization. The hooks capture everything else automatically.

## That's it

Everything else — edit tracking, task-outcome reconciliation, index freshness — is handled by hooks. If hooks aren't registered, run \`npm run doctor\` in the Optima repo.
`;

/**
 * Write .claude/rules/optima-feedback.md with the advisory content.
 * Skips write if the file already exists with identical content.
 * Returns true if the file was written, false if skipped.
 */
export async function writeFeedbackRules(projectRoot: string): Promise<boolean> {
  const rulesDir = join(projectRoot, ".claude", "rules");
  const rulesPath = join(rulesDir, "optima-feedback.md");

  if (existsSync(rulesPath)) {
    try {
      const existing = await readFile(rulesPath, "utf-8");
      if (sha256(existing) === sha256(FEEDBACK_RULES_CONTENT)) {
        logger.debug("feedback-rules", "feedback rules unchanged — skipping write", { path: rulesPath });
        return false;
      }
    } catch { /* unreadable — overwrite */ }
  }

  await mkdir(rulesDir, { recursive: true });
  await writeFile(rulesPath, FEEDBACK_RULES_CONTENT, "utf-8");
  logger.info("feedback-rules", "feedback rules written", { path: rulesPath });
  return true;
}
