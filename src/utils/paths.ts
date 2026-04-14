import { resolve, join } from "node:path";
import { lstatSync, readFileSync, existsSync } from "node:fs";
import ignore from "ignore";
import { OptimaError } from "../types.js";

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
    throw new OptimaError("PATH_NOT_FOUND", `Path does not exist: ${inputPath}`);
  }

  return normalizePath(resolved);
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
    } catch {
      // If .gitignore can't be read, proceed without it
    }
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
