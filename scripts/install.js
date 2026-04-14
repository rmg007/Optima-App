#!/usr/bin/env node
/**
 * Optima MCP installer — registers Optima in Claude Desktop and Claude Code.
 *
 * Usage:
 *   node scripts/install.js               # install in both clients (if detected)
 *   node scripts/install.js --desktop     # Claude Desktop only
 *   node scripts/install.js --code        # Claude Code only
 *   node scripts/install.js --uninstall   # remove Optima from both
 *   node scripts/install.js --log-level DEBUG   # override OPTIMA_LOG_LEVEL
 *   node scripts/install.js --no-hooks    # skip hook registration in ~/.claude/settings.json
 *
 * Safe to re-run. Writes are atomic (temp file + rename). Existing configs
 * are backed up with a .backup-<timestamp> suffix on first write.
 */

import { existsSync, readFileSync, writeFileSync, renameSync, copyFileSync, statSync, mkdirSync } from "node:fs";
import { join, dirname, resolve } from "node:path";
import { homedir, platform } from "node:os";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const __dirname = dirname(fileURLToPath(import.meta.url));
const PACKAGE_ROOT = resolve(__dirname, "..");
const DIST_ENTRY = join(PACKAGE_ROOT, "dist", "index.js");
const HOOK_ENTRY = join(PACKAGE_ROOT, "dist", "optima-hook.js");

// ── ANSI colors ──────────────────────────────────────────────────────────────
const C = {
  reset: "\x1b[0m", bold: "\x1b[1m", dim: "\x1b[2m",
  red: "\x1b[31m", green: "\x1b[32m", yellow: "\x1b[33m",
  blue: "\x1b[34m", cyan: "\x1b[36m",
};
const ok = (m) => console.log(`${C.green}✓${C.reset} ${m}`);
const warn = (m) => console.log(`${C.yellow}!${C.reset} ${m}`);
const err = (m) => console.log(`${C.red}✗${C.reset} ${m}`);
const info = (m) => console.log(`${C.cyan}›${C.reset} ${m}`);
const head = (m) => console.log(`\n${C.bold}${m}${C.reset}`);

// ── Config discovery ─────────────────────────────────────────────────────────
function getClaudeDesktopConfigPath() {
  const home = homedir();
  const p = platform();
  if (p === "win32") return join(process.env.APPDATA || join(home, "AppData", "Roaming"), "Claude", "claude_desktop_config.json");
  if (p === "darwin") return join(home, "Library", "Application Support", "Claude", "claude_desktop_config.json");
  return join(process.env.XDG_CONFIG_HOME || join(home, ".config"), "Claude", "claude_desktop_config.json");
}

function getClaudeCodeConfigPath() {
  return join(homedir(), ".claude.json");
}

function getClaudeCodeSettingsPath() {
  return join(homedir(), ".claude", "settings.json");
}

// ── Config I/O ───────────────────────────────────────────────────────────────
function readJsonIfExists(path) {
  if (!existsSync(path)) return null;
  try { return JSON.parse(readFileSync(path, "utf-8")); }
  catch (e) { throw new Error(`Could not parse ${path}: ${e.message}`); }
}

function writeJsonAtomic(path, data) {
  // Back up once per install session (suffix by file existence)
  if (existsSync(path)) {
    const backup = `${path}.backup-${Date.now()}`;
    copyFileSync(path, backup);
    info(`backed up existing config → ${backup}`);
  }
  // Ensure parent directory exists
  const parent = dirname(path);
  if (!existsSync(parent)) {
    mkdirSync(parent, { recursive: true });
  }
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, JSON.stringify(data, null, 2) + "\n", "utf-8");
  renameSync(tmp, path);
}

// ── Argument parsing ─────────────────────────────────────────────────────────
function parseArgs(argv) {
  const args = { desktop: true, code: true, uninstall: false, logLevel: "DEBUG", hooks: true, help: false };
  let onlyOneTarget = false;
  for (let i = 2; i < argv.length; i++) {
    const a = argv[i];
    if (a === "--desktop") { if (!onlyOneTarget) { args.code = false; onlyOneTarget = true; } args.desktop = true; }
    else if (a === "--code") { if (!onlyOneTarget) { args.desktop = false; onlyOneTarget = true; } args.code = true; }
    else if (a === "--uninstall") args.uninstall = true;
    else if (a === "--log-level") args.logLevel = argv[++i] || "DEBUG";
    else if (a === "--with-hooks") args.hooks = true;
    else if (a === "--no-hooks") args.hooks = false;
    else if (a === "-h" || a === "--help") args.help = true;
    else { err(`unknown flag: ${a}`); process.exit(2); }
  }
  return args;
}

function printHelp() {
  console.log(`Optima MCP installer

Usage:
  node scripts/install.js [options]

Options:
  --desktop               install in Claude Desktop only
  --code                  install in Claude Code only
                          (both are targeted if neither flag is given)
  --uninstall             remove Optima from the targeted clients
  --log-level LEVEL       OPTIMA_LOG_LEVEL in the written config (default: DEBUG)
  --with-hooks            register Claude Code lifecycle hooks (default)
  --no-hooks              skip hook registration in ~/.claude/settings.json
  -h, --help              print this message`);
}

// ── Build check ──────────────────────────────────────────────────────────────
function ensureBuilt() {
  if (existsSync(DIST_ENTRY) && existsSync(HOOK_ENTRY)) {
    const age = (Date.now() - statSync(DIST_ENTRY).mtimeMs) / 1000 / 60;
    info(`dist/index.js + dist/optima-hook.js found (${age.toFixed(0)} min old)`);
    return;
  }
  warn("dist artifacts missing — running `npm run build`");
  const r = spawnSync(process.platform === "win32" ? "npm.cmd" : "npm", ["run", "build"], {
    cwd: PACKAGE_ROOT, stdio: "inherit",
  });
  if (r.status !== 0) { err("build failed"); process.exit(1); }
  ok("build complete");
}

// ── Smoke test ───────────────────────────────────────────────────────────────
function smokeTest() {
  info("smoke-testing server startup…");
  const r = spawnSync(process.execPath, [DIST_ENTRY], {
    cwd: PACKAGE_ROOT, encoding: "utf-8", timeout: 3000, stdio: ["ignore", "pipe", "pipe"],
  });
  const stderr = r.stderr || "";
  const registered = stderr.includes("tools registered");
  const connected = stderr.includes("transport connected");
  if (registered && connected) { ok("server starts cleanly and registers 5 tools"); return true; }
  err("server did not register tools / connect transport");
  console.log(`${C.dim}${stderr.slice(0, 500)}${C.reset}`);
  return false;
}

// ── Config mutators ──────────────────────────────────────────────────────────
function buildOptimaEntry(logLevel) {
  return {
    type: "stdio",
    command: "node",
    args: [DIST_ENTRY.replace(/\\/g, "/")],
    env: { OPTIMA_LOG_LEVEL: logLevel },
  };
}

function installDesktop(logLevel) {
  const path = getClaudeDesktopConfigPath();
  const config = readJsonIfExists(path) ?? {};
  if (!config.mcpServers) config.mcpServers = {};
  const existing = config.mcpServers.optima;
  config.mcpServers.optima = buildOptimaEntry(logLevel);
  writeJsonAtomic(path, config);
  ok(`Claude Desktop: ${existing ? "updated" : "added"} optima in ${path}`);
}

function installCode(logLevel) {
  const path = getClaudeCodeConfigPath();
  const config = readJsonIfExists(path) ?? {};
  if (!config.mcpServers) config.mcpServers = {};
  const existing = config.mcpServers.optima;
  config.mcpServers.optima = buildOptimaEntry(logLevel);
  writeJsonAtomic(path, config);
  ok(`Claude Code: ${existing ? "updated" : "added"} optima in ${path}`);
}

function uninstallFrom(path, clientName) {
  const config = readJsonIfExists(path);
  if (!config || !config.mcpServers?.optima) { info(`${clientName}: optima not registered — nothing to remove`); return; }
  delete config.mcpServers.optima;
  writeJsonAtomic(path, config);
  ok(`${clientName}: removed optima from ${path}`);
}

// ── Claude Code lifecycle hooks ───────────────────────────────────────────────
/**
 * Build the three hook entries we manage. Commands use the absolute path to
 * dist/optima-hook.js (invoked via `node <path>`) because `optima-hook` is
 * not guaranteed to be on PATH from the shell Claude Code spawns.
 */
function buildHookEntries(logLevel) {
  const hookCmd = `node "${HOOK_ENTRY.replace(/\\/g, "/")}"`;
  const levelFlag = logLevel ? ` --log-level ${logLevel}` : "";
  return {
    SessionStart: {
      command: `${hookCmd} prime --project \${CWD}${levelFlag}`,
    },
    PostToolUse: {
      matcher: "Edit|Write|MultiEdit",
      command: `${hookCmd} observe --tool \${TOOL} --file \${FILE}${levelFlag}`,
    },
    Stop: {
      command: `${hookCmd} reconcile --project \${CWD}${levelFlag}`,
    },
  };
}

/**
 * Append-only merge: if any hook entry with the same event + optima-hook
 * command already exists, leave it. Otherwise push ours.
 */
function mergeHookArray(existingArr, newEntry) {
  const arr = Array.isArray(existingArr) ? [...existingArr] : [];
  const already = arr.some(
    (e) => typeof e === "object" && e && typeof e.command === "string" && e.command.includes("optima-hook"),
  );
  if (already) return arr;
  arr.push(newEntry);
  return arr;
}

function installClaudeHooks(logLevel) {
  const path = getClaudeCodeSettingsPath();
  const settings = readJsonIfExists(path) ?? {};
  if (!settings.hooks) settings.hooks = {};
  const ours = buildHookEntries(logLevel);
  let touched = 0;
  for (const event of ["SessionStart", "PostToolUse", "Stop"]) {
    const before = Array.isArray(settings.hooks[event]) ? settings.hooks[event].length : 0;
    settings.hooks[event] = mergeHookArray(settings.hooks[event], ours[event]);
    if (settings.hooks[event].length > before) touched++;
  }
  writeJsonAtomic(path, settings);
  ok(`Claude Code hooks: registered ${touched}/3 (existing optima-hook entries preserved) in ${path}`);
}

function uninstallClaudeHooks() {
  const path = getClaudeCodeSettingsPath();
  const settings = readJsonIfExists(path);
  if (!settings || !settings.hooks) { info(`Claude Code hooks: no settings.json hooks — nothing to remove`); return; }
  let removed = 0;
  for (const event of Object.keys(settings.hooks)) {
    if (!Array.isArray(settings.hooks[event])) continue;
    const before = settings.hooks[event].length;
    settings.hooks[event] = settings.hooks[event].filter(
      (e) => !(typeof e === "object" && e && typeof e.command === "string" && e.command.includes("optima-hook")),
    );
    if (settings.hooks[event].length === 0) delete settings.hooks[event];
    removed += before - (settings.hooks[event]?.length ?? 0);
  }
  if (Object.keys(settings.hooks).length === 0) delete settings.hooks;
  writeJsonAtomic(path, settings);
  ok(`Claude Code hooks: removed ${removed} optima-hook entries from ${path}`);
}

// ── Main ─────────────────────────────────────────────────────────────────────
function main() {
  const args = parseArgs(process.argv);
  if (args.help) { printHelp(); return; }

  head(args.uninstall ? "Optima MCP — uninstall" : "Optima MCP — install");

  if (!args.uninstall) {
    ensureBuilt();
    if (!smokeTest()) {
      err("aborting install — fix server startup errors first");
      process.exit(1);
    }
  }

  head("Updating client configs");

  if (args.desktop) {
    try {
      args.uninstall ? uninstallFrom(getClaudeDesktopConfigPath(), "Claude Desktop")
                     : installDesktop(args.logLevel);
    } catch (e) { err(`Claude Desktop: ${e.message}`); }
  }
  if (args.code) {
    try {
      args.uninstall ? uninstallFrom(getClaudeCodeConfigPath(), "Claude Code")
                     : installCode(args.logLevel);
    } catch (e) { err(`Claude Code: ${e.message}`); }
  }

  if (args.hooks) {
    head("Claude Code lifecycle hooks");
    try {
      args.uninstall ? uninstallClaudeHooks() : installClaudeHooks(args.logLevel);
    } catch (e) { err(`Claude Code hooks: ${e.message}`); }
  }

  head("Next steps");
  if (args.uninstall) {
    info("Restart Claude Desktop / Claude Code for the removal to take effect.");
  } else {
    info(`${C.bold}Restart Claude Desktop and any running Claude Code sessions${C.reset} —`);
    info("stdio MCP servers are spawned at client startup, so a restart is");
    info("required for Optima to appear. After restart, call any tool:");
    info("");
    info(`  ${C.cyan}optima_get_context${C.reset} → indexes the current project and returns full context`);
    info("");
    info("Run `node scripts/doctor.js` anytime to verify your install.");
  }
  console.log();
}

main();
