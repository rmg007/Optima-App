import { getDatabase } from "../db/connection.js";
import { DismissWarningInputSchema } from "../schemas.js";
import { logger } from "../utils/logger.js";
import { OptimaError } from "../types.js";
import type { DismissWarningOutput } from "../types.js";

export async function handleDismissWarning(params: unknown): Promise<DismissWarningOutput> {
  const input = DismissWarningInputSchema.parse(params);
  const db = getDatabase();

  // Verify the finding exists
  const finding = db.prepare(
    `SELECT sf.id, fi.path AS file, sf.line, sf.pattern_name, sf.severity, sf.dismissed
     FROM security_findings sf
     JOIN file_index fi ON fi.id = sf.file_id
     WHERE sf.id = ?`,
  ).get(input.finding_id) as {
    id: number; file: string; line: number; pattern_name: string;
    severity: string; dismissed: number;
  } | undefined;

  if (!finding) {
    throw new OptimaError("INVALID_INPUT", `Security finding ${input.finding_id} not found`);
  }

  const alreadyDismissed = finding.dismissed === 1;

  if (!alreadyDismissed) {
    db.prepare(
      `UPDATE security_findings SET dismissed = 1 WHERE id = ?`,
    ).run(input.finding_id);

    logger.info("dismiss-warning", "security finding dismissed", {
      finding_id: input.finding_id,
      file: finding.file,
      line: finding.line,
      pattern: finding.pattern_name,
      severity: finding.severity,
      reason: input.reason,
    });
  } else {
    logger.debug("dismiss-warning", "finding already dismissed", {
      finding_id: input.finding_id,
    });
  }

  const remaining = db.prepare(
    `SELECT COUNT(*) as count FROM security_findings WHERE dismissed = 0`,
  ).get() as { count: number };

  return {
    dismissed: !alreadyDismissed,
    finding_id: input.finding_id,
    file: finding.file,
    line: finding.line,
    pattern_name: finding.pattern_name,
    was_already_dismissed: alreadyDismissed,
    remaining_warnings: remaining.count,
  };
}
