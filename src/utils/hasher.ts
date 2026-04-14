import { createHash } from "node:crypto";

/** Compute SHA-256 hex digest of a string or Buffer. */
export function sha256(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}
