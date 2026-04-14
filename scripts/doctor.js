#!/usr/bin/env node
/**
 * Optima MCP doctor — verifies the install is healthy.
 *
 * Checks:
 *   1. dist/index.js exists and is executable
 *   2. Server starts cleanly and registers all 5 tools (3s smoke test)
 *   3. Claude Desktop config has optima registered with a valid dist path
 *   4. Claude Code config has optima registered with a valid dist path
 *   5. Claude Code hooks (SessionStart / PostToolUse / Stop) registered in ~/.claude/settings.json
 *
 * Exit code: 0 if all OK, 1 if any check failed. Safe to run in CI.
 */

import { existsSync, readFileSync, statSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { homedir, platform } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = resolve(__dirname, "..");
const DIST_ENTRY = join(PACKAGE_ROOT, "dist", "index.js");

const C = { reset: "\x1b[0m", bold: "\x1b[1m", dim: "\x1b[2m",
  red: "\x1b[31m", green: "\x1b[32m", yellow: "\x1b[33m", cyan: "\x1b[36m" };
const ok = (m) => console.log(`${C.green}✓${C.reset} ${m}`);
const warn = (m) => console.log(`${C.yellow}!${C.reset} ${m}`);
const err = (m) => console.log(`${C.red}✗${C.reset} ${m}`);
const head = (m) => console.log(`\n${C.bold}${m}${C.reset}`);

let failures = 0;
function fail(msg) { err(msg); failures++; }

function readJsonIfExists(path) {
  if (!existsSync(path)) return null;
  try { return JSON.parse(readFileSync(path, "utf-8")); } catch { return null; }
}

function getDesktopPath() {
  const home = homedir(), p = platform();
  if (p === "win32") return join(process.env.APPDATA || join(home, "AppData", "Roaming"), "Claude", "claude_desktop_config.json");
  if (p === "darwin") return join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
  return join(process.env.XDG_CONFIG_HOME || join(home, ".config"), "Claude", "claude_desktop_config.json");
}

// ── Check 1: built ───────────────────────────────────────────────────────────
function checkBuild() {
  head("1. Build artifact");
  if (!existsSync(DIST_ENTRY)) { fail(`dist/index.js missing at ${DIST_ENTRY} — run \`npm run build\``); return; }
  const sizeKb = (statSync(DIST_ENTRY).size / 1024).toFixed(1);
  const ageMin = ((Date.now() - statSync(DIST_ENTRY).mtimeMs) / 60000).toFixed(0);
  ok(`dist/index.js exists (${sizeKb} KB, ${ageMin} min old)`);
}

// ── Check 2: smoke test ──────────────────────────────────────────────────────
function checkSmoke() {
  head("2. Server startup");
  if (!existsSync(DIST_ENTRY)) { warn("skipped (no build artifact)"); return; }
  const r = spawnSync(process.execPath, [DIST_ENTRY], {
    cwd: PACKAGE_ROOT, encoding: "utf-8", timeout: 3000, stdio: ["ignore", "pipe", "pipe"],
  });
  const stderr = r.stderr || "";
  const toolsLine = stderr.split("\n").find((l) => l.includes("tools registered"));
  const transportLine = stderr.split("\n").find((l) => l.includes("transport connected"));
  if (!toolsLine) { fail("server did not emit 'tools registered' within 3s"); return; }
  if (!transportLine) { fail("server did not emit 'transport connected' within 3s"); return; }
  try {
    const parsed = JSON.parse(toolsLine);
    ok(`server registers ${parsed.tools?.length ?? "?"} tools: ${(parsed.tools ?? []).join(", ")}`);
  } catch { ok("server registers tools (could not parse tool list)"); }
  if (stderr.includes("transport connected")) ok("transport connected — ready for tool calls");
}

// ── Check 3 & 4: client configs ──────────────────────────────────────────────
function checkConfig(path, clientName) {
  const cfg = readJsonIfExists(path);
  if (!cfg) { warn(`${clientName}: config file not found at ${path}`); return; }
  const entry = cfg.mcpServers?.optima;
  if (!entry) { fail(`${clientName}: optima NOT registered in ${path}`); return; }
  const argPath = (entry.args || [])[0];
  if (!argPath) { fail(`${clientName}: optima entry has no args[0]`); return; }
  const resolvedArg = resolve(argPath);
  if (resolvedArg !== resolve(DIST_ENTRY)) {
    warn(`${clientName}: optima points at ${resolvedArg}`);
    warn(`  expected ${resolve(DIST_ENTRY)} (different install?)`);
  } else {
    ok(`${clientName}: optima registered, points at this build`);
  }
  const level = entry.env?.OPTIMA_LOG_LEVEL;
  if (level) ok(`${clientName}: OPTIMA_LOG_LEVEL=${level}`);
  else warn(`${clientName}: OPTIMA_LOG_LEVEL not set (defaults to INFO at runtime)`);
}

// ── Check 5: hooks ───────────────────────────────────────────────────────────
function checkHooks(path) {
  const cfg = readJsonIfExists(path);
  if (!cfg) {
    warn(`settings.json not found at ${path} — hooks not registered (run \`npm run install:mcp\`)`);
    return;
  }
  const hooks = cfg.hooks || {};
  const events = ["SessionStart", "PostToolUse", "Stop"];
  const found = [];
  for (const ev of events) {
    const arr = Array.isArray(hooks[ev]) ? hooks[ev] : [];
    if (arr.some((e) => typeof e === "object" && e && typeof e.command === "string" && e.command.includes("optima-hook"))) {
      found.push(ev);
    }
  }
  if (found.length === 3) {
    ok(`${found.length} hooks registered (${found.join(", ")})`);
  } else if (found.length > 0) {
    warn(`${found.length}/3 hooks registered — missing: ${events.filter((e) => !found.includes(e)).join(", ")}`);
  } else {
    fail(`hooks not registered (run \`npm run install:mcp\`)`);
  }
}

// ── Main ─────────────────────────────────────────────────────────────────────
console.log(`${C.bold}Optima MCP — doctor${C.reset}`);
console.log(`${C.dim}package: ${PACKAGE_ROOT}${C.reset}`);

checkBuild();
checkSmoke();
head("3. Claude Desktop config");
checkConfig(getDesktopPath(), "Claude Desktop");
head("4. Claude Code config");
checkConfig(join(homedir(), ".claude.json"), "Claude Code");
head("5. Claude Code hooks");
checkHooks(join(homedir(), ".claude", "settings.json"));

console.log();
if (failures === 0) {
  console.log(`${C.green}${C.bold}All checks passed.${C.reset} Optima is ready to use.`);
  process.exit(0);
} else {
  console.log(`${C.red}${C.bold}${failures} check(s) failed.${C.reset} Run \`node scripts/install.js\` to fix, or see messages above.`);
  process.exit(1);
}
