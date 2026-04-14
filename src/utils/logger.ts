/**
 * Structured JSON logger for the Optima MCP server.
 *
 * ALL output goes to stderr — stdout is reserved exclusively for the
 * MCP protocol (JSON-RPC messages). Mixing log lines into stdout would
 * corrupt the protocol stream.
 *
 * Log format (newline-delimited JSON):
 *   { "ts": "<ISO8601>", "level": "INFO", "component": "get-context", "msg": "...", ...extraFields }
 *
 * Log level is controlled by the OPTIMA_LOG_LEVEL environment variable.
 * Valid values: DEBUG | INFO | WARN | ERROR  (case-insensitive, default: INFO)
 */

export type LogLevel = "DEBUG" | "INFO" | "WARN" | "ERROR";

const LEVELS: Record<LogLevel, number> = { DEBUG: 0, INFO: 1, WARN: 2, ERROR: 3 };

function resolveLevel(): LogLevel {
  const raw = (process.env.OPTIMA_LOG_LEVEL ?? "DEBUG").toUpperCase();
  return (raw in LEVELS ? raw : "DEBUG") as LogLevel;
}

let activeLevel: LogLevel = resolveLevel();

/** Override the active log level at runtime (useful in tests). */
export function setLogLevel(level: LogLevel): void {
  activeLevel = level;
}

/** Reset to the value in OPTIMA_LOG_LEVEL (called after tests). */
export function resetLogLevel(): void {
  activeLevel = resolveLevel();
}

type Fields = Record<string, unknown>;

function emit(level: LogLevel, component: string, msg: string, fields?: Fields): void {
  if (LEVELS[level] < LEVELS[activeLevel]) return;
  const entry = {
    ts: new Date().toISOString(),
    level,
    component,
    msg,
    ...fields,
  };
  process.stderr.write(JSON.stringify(entry) + "\n");
}

export const logger = {
  debug: (component: string, msg: string, fields?: Fields) => emit("DEBUG", component, msg, fields),
  info:  (component: string, msg: string, fields?: Fields) => emit("INFO",  component, msg, fields),
  warn:  (component: string, msg: string, fields?: Fields) => emit("WARN",  component, msg, fields),
  error: (component: string, msg: string, fields?: Fields) => emit("ERROR", component, msg, fields),
};
