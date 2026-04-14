# Optima MCP Server

A headless [Model Context Protocol](https://modelcontextprotocol.io/) (MCP) server for Claude Code that provides persistent project memory, automatic code indexing, and contextual awareness.

Optima remembers what you've learned — error fixes, architectural rules, patterns, preferences, and task outcomes — and surfaces them when they're relevant. It also indexes your codebase with tree-sitter, detects secrets, and generates a `CLAUDE.md` file that keeps Claude Code aligned with your project's conventions.

## Features

- **Automatic code indexing** — Tree-sitter-based entity extraction (functions, classes, interfaces, types, variables) with incremental re-indexing on file changes
- **Error memory** — Records error fixes with deduplication via normalized hashing. Surfaces relevant gotchas when you encounter similar errors
- **Architectural rules** — Stores patterns, preferences, and rules. Surfaces them scoped to the directory you're working in
- **Task outcomes** — Records what you did, whether it worked, and what you learned
- **Secret scanning** — Detects AWS keys, private keys, JWTs, connection strings, API keys, and GitHub tokens during indexing. Never stores raw secret values
- **FTS5 full-text search** — Cross-directory search for gotchas and rules via `search_query` parameter
- **CLAUDE.md generation** — Automatically generates and maintains a `CLAUDE.md` file with project context, gotchas, and rules (capped at 40 instructions to stay within context budget)
- **Structured JSON logging** — Every operation logged to stderr in NDJSON format for debugging and improvement

## Installation — plug & play

```bash
git clone https://github.com/rmg007/Optima-App.git
cd Optima-App/Optima
npm install
npm run install:mcp     # builds, smoke-tests, and registers in both clients
```

That's it. `install:mcp` will:

1. Run `npm run build` if `dist/index.js` is missing
2. Smoke-test the server (verifies all 5 tools register and transport connects)
3. Back up your existing Claude Desktop and Claude Code configs
4. Register Optima in **both** `claude_desktop_config.json` and `~/.claude.json`

**Then restart Claude Desktop / any Claude Code sessions** — stdio MCP servers are spawned at client startup, so a restart is required for Optima to appear.

### Verify the install

```bash
npm run doctor          # health check — 0 exit code if everything is good
```

Sample output:
```
✓ dist/index.js exists (95.0 KB, 32 min old)
✓ server registers 5 tools: optima_get_context, optima_memorize, optima_reindex, optima_dismiss_warning, optima_forget
✓ transport connected — ready for tool calls
✓ Claude Desktop: optima registered, points at this build
✓ Claude Code: optima registered, points at this build
All checks passed. Optima is ready to use.
```

### Installer flags

```bash
node scripts/install.js --desktop          # install in Claude Desktop only
node scripts/install.js --code             # install in Claude Code only
node scripts/install.js --log-level INFO   # change OPTIMA_LOG_LEVEL (default: DEBUG)
npm run uninstall:mcp                      # remove from both clients
```

### Manual configuration (if you prefer)

```json
{
  "mcpServers": {
    "optima": {
      "command": "node",
      "args": ["/absolute/path/to/Optima/dist/index.js"],
      "env": { "OPTIMA_LOG_LEVEL": "DEBUG" }
    }
  }
}
```

### Environment Variables

| Variable | Default | Description |
|----------|---------|-------------|
| `OPTIMA_LOG_LEVEL` | `INFO` | Log verbosity: `DEBUG`, `INFO`, `WARN`, `ERROR`. The installer writes `DEBUG` by default. |

## MCP Tools

### `optima_get_context`

Use before modifying any files in a directory. Returns project metadata, directory entities, relevant gotchas, architectural rules, task insights, security warnings, and dependency context. Lazily re-indexes changed files.

**Parameters:**
- `path` (required) — Directory path to get context for
- `task_type` (optional) — `bug_fix`, `feature`, `refactor`, `test`, or `review`
- `search_query` (optional) — FTS5 search across all gotchas and rules project-wide

### `optima_memorize`

Use after fixing an error, discovering a rule, or completing a task. Stores memories with deduplication and triggers CLAUDE.md regeneration.

**Parameters:**
- `type` (required) — `error_fix`, `architectural_rule`, `pattern`, `preference`, or `task_outcome`
- Type-specific fields (error text, resolution, rule content, etc.)
- `directory` (optional) — Scope the memory to a directory
- `tags` (optional) — Tags for categorization

### `optima_reindex`

Use after major refactoring or when get_context returns stale results. Performs a full re-index of the project or a specific path.

**Parameters:**
- `path` (optional) — Specific path to re-index (defaults to project root)
- `reason` (optional) — Why re-indexing is needed

### `optima_dismiss_warning`

Use to dismiss a security finding that is a false positive, test fixture, or already-rotated secret.

**Parameters:**
- `finding_id` (required) — ID from the `security_warnings` array in get_context output
- `reason` (required) — Why this finding is being dismissed

### `optima_forget`

Use to remove a stale, incorrect, or outdated memory. Triggers CLAUDE.md regeneration.

**Parameters:**
- `memory_id` (required) — ID from gotchas, architectural_rules, or task_insights arrays
- `reason` (required) — Why this memory should be removed

## Tech Stack

- **TypeScript** — Strict mode, ESM
- **better-sqlite3** — Embedded SQLite with WAL mode
- **tree-sitter** — Incremental parsing for entity extraction
- **@modelcontextprotocol/sdk** — MCP protocol implementation
- **Zod** — Runtime schema validation for all tool inputs
- **tsup** — Build toolchain
- **Vitest** — Test framework

## Development

```bash
# Run tests
npm test

# Type check
npm run lint

# Build
npm run build

# Watch tests
npm run test:watch
```

## Data Storage

Optima stores all data in a `.optima/` directory at the project root:
- `optima.db` — SQLite database (WAL mode, foreign keys enabled)
- `.gitignore` — Auto-created to exclude the database from version control

The database schema is managed through versioned migrations that run automatically on startup.

## Logging

All logs go to **stderr** (stdout is reserved for the MCP JSON-RPC protocol). Logs are newline-delimited JSON, parseable with `jq`:

```bash
# Tail logs when running manually
OPTIMA_LOG_LEVEL=DEBUG node dist/index.js 2>optima.log
tail -f optima.log | jq .

# Filter to errors only
tail -f optima.log | jq 'select(.level == "ERROR")'

# Watch tool invocations
tail -f optima.log | jq 'select(.component == "tool")'
```

See `Optima_Documentations_Only/06_observability.md` for the full logging reference.

## Using VS Code Copilot?

See [Roadie](https://github.com/rmg007/Roadie) — same design philosophy, targets VS Code Copilot as its native environment.

## License

MIT
