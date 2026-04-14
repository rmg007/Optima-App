import { resolve, join } from "node:path";
import { lstatSync, readFileSync, existsSync } from "node:fs";
import ignore from "ignore";
import { OptimaError } from "../types.js";
import { logger } from "./logger.js";

/** Normalize path separators to forward slashes. */
export function normalizePath(p: string): string {
  return p.replace(/\\/g, "/");
}

/**
 * Validate that resolvedPath is inside projectRoot (prevents path traversal).
 * Throws OptimaError("PATH_NOT_FOUND") if the resolved path escapes the project root.
 */
export function validatePathInRoot(resolvedPath: string, projectRoot: string): void {
  const normalizedResolved = normalizePath(resolve(resolvedPath));
  const normalizedRoot = normalizePath(resolve(projectRoot));
  if (
    normalizedResolved !== normalizedRoot &&
    !normalizedResolved.startsWith(normalizedRoot + "/")
  ) {
    throw new OptimaError("PATH_NOT_FOUND", "Path escapes project root");
  }
}

/**
 * Resolve inputPath relative to projectRoot, validate it stays inside the root,
 * and return the normalized forward-slash path.
 * Throws OptimaError("PATH_NOT_FOUND") if path escapes root or doesn't exist on disk.
 */
export function resolveAndValidate(inputPath: string, projectRoot: string): string {
  const resolved = resolve(projectRoot, inputPath);
  validatePathInRoot(resolved, projectRoot);

  if (!existsSync(resolved)) {
    logger.warn("paths", "path does not exist", { input: inputPath, resolved });
    throw new OptimaError("PATH_NOT_FOUND", `Path does not exist: ${inputPath}`);
  }

  const normalized = normalizePath(resolved);
  logger.debug("paths", "resolveAndValidate", { input: inputPath, resolved: normalized });
  return normalized;
}

/** Returns true if the path is a symlink (via lstatSync). */
export function isSymlink(filePath: string): boolean {
  try {
    return lstatSync(filePath).isSymbolicLink();
  } catch {
    return false;
  }
}

/**
 * Build an ignore instance from .gitignore files in the project root.
 * Loads projectRoot/.gitignore only — no recursive .gitignore traversal.
 * Always adds .optima/ and node_modules/ as ignored.
 */
export function buildIgnoreFilter(projectRoot: string): ReturnType<typeof ignore> {
  const ig = ignore();

  // Always exclude these
  ig.add([".optima/", "node_modules/", ".git/"]);

  const gitignorePath = join(projectRoot, ".gitignore");
  if (existsSync(gitignorePath)) {
    try {
      const content = readFileSync(gitignorePath, "utf-8");
      ig.add(content);
      const ruleCount = content.split("\n").filter(l => l.trim() && !l.startsWith("#")).length;
      logger.debug("paths", "buildIgnoreFilter loaded .gitignore", { rules: ruleCount });
    } catch {
      logger.warn("paths", "failed to read .gitignore", { path: gitignorePath });
    }
  } else {
    logger.debug("paths", "no .gitignore found", { root: projectRoot });
  }

  return ig;
}

/**
 * Strip directory scoping boundaries — ensures `src/api` doesn't match `src/api-v2/`.
 * Both inputs must already be forward-slash normalized.
 * Returns true if candidateDir is a parent of (or equal to) requestedPath.
 */
export function directoryMatches(requestedPath: string, candidateDir: string): boolean {
  // Strip trailing slashes for comparison
  const req = requestedPath.replace(/\/$/, "");
  const dir = candidateDir.replace(/\/$/, "");
  return req === dir || req.startsWith(dir + "/");
}
