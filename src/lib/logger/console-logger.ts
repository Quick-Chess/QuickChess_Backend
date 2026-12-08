/**
 * A dependency-free Logger implementation built on console.
 *
 * Two output formats:
 *   - json:   one JSON object per line → machine-readable (log collectors, production)
 *   - pretty: human-readable, colored  → local development
 *
 * This is the ONLY file allowed to call console.* (enforced by ESLint).
 *
 * Sensitive data is hidden before anything is written: fields named like a secret
 * (see SENSITIVE_KEYS) become "[redacted]", and errors are cleaned (see cleanError).
 * This covers top-level fields and errors (including their causes), not values nested
 * deeper inside plain objects, so log secrets under one of these names, never inside
 * another object.
 */
import { inspect, styleText } from 'node:util';
import type { LogContext, Logger, LogLevel } from './types.js';

export interface ConsoleLoggerOptions {
  /** Minimum level to output. 'silent' disables all output. */
  level: LogLevel | 'silent';
  format: 'pretty' | 'json';
  /** Fields attached to every line (used by child loggers). */
  bindings?: LogContext;
  /**
   * Called on EVERY write to fetch fields that change at runtime (e.g. the current
   * request's reqId). The logger doesn't know or care where they come from.
   */
  contextProvider?: () => LogContext | undefined;
}

// Numeric weights let us compare levels: a line is printed if its weight >= threshold.
const LEVEL_WEIGHT: Record<LogLevel, number> = {
  trace: 10,
  debug: 20,
  info: 30,
  warn: 40,
  error: 50,
  fatal: 60,
};

const RESERVED_KEYS = new Set(['level', 'time', 'msg']);

// Field names whose values must never appear in logs.
// `params` = the values of a failed database query, which database libraries (e.g. Drizzle)
// attach to their errors. Unused until a database is added; kept so logs stay safe then.
const SENSITIVE_KEYS = new Set([
  'password',
  'passwordHash',
  'accessToken',
  'refreshToken',
  'authorization',
  'params',
]);
const REDACTED = '[redacted]';

export function createConsoleLogger(options: ConsoleLoggerOptions): Logger {
  const threshold = options.level === 'silent' ? Infinity : LEVEL_WEIGHT[options.level];
  const bindings = options.bindings ?? {};

  function write(level: LogLevel, message: string, context?: LogContext): void {
    if (LEVEL_WEIGHT[level] < threshold) return; // cheap early exit for disabled levels

    // Precedence (later wins): dynamic context < child bindings < per-call context.
    const fields = hideSensitive(mergeFields([options.contextProvider?.(), bindings, context]));
    const time = new Date();

    const line =
      options.format === 'json'
        ? formatJson(level, time, message, fields)
        : formatPretty(level, time, message, fields);

    // error/fatal → stderr, everything else → stdout (lets ops route them separately).
    if (LEVEL_WEIGHT[level] >= LEVEL_WEIGHT.error) console.error(line);
    else console.log(line);
  }

  return {
    trace: (message, context) => write('trace', message, context),
    debug: (message, context) => write('debug', message, context),
    info: (message, context) => write('info', message, context),
    warn: (message, context) => write('warn', message, context),
    error: (message, context) => write('error', message, context),
    fatal: (message, context) => write('fatal', message, context),
    child: (extra) => createConsoleLogger({ ...options, bindings: { ...bindings, ...extra } }),
  };
}

// ── helpers ──────────────────────────────────────────────────────────────────

/** Merge field sources in order, dropping keys that would clobber level/time/msg. */
function mergeFields(sources: (LogContext | undefined)[]): LogContext {
  const merged: LogContext = {};
  for (const source of sources) {
    if (!source) continue;
    for (const [key, value] of Object.entries(source)) {
      if (!RESERVED_KEYS.has(key)) merged[key] = value;
    }
  }
  return merged;
}

/** Replace sensitive values with "[redacted]" and clean every error. */
function hideSensitive(fields: LogContext): LogContext {
  const safe: LogContext = {};
  for (const [key, value] of Object.entries(fields)) {
    if (SENSITIVE_KEYS.has(key)) {
      safe[key] = REDACTED;
    } else if (value instanceof Error) {
      safe[key] = cleanError(value);
    } else {
      safe[key] = value;
    }
  }
  return safe;
}

/**
 * A copy of the error without sensitive data. A failed database query (e.g. from Drizzle)
 * puts its VALUES both in a `params` field and at the end of the message:
 *   'Failed query: insert into "games" ...\nparams: player-1,player-2,...'
 * The copy keeps the query text (useful for debugging) but drops the values.
 * The error's cause is cleaned the same way (up to 5 levels deep).
 */
function cleanError(error: Error, depth = 0): Error {
  const message = error.message.replace(/\nparams: [\s\S]*$/, '');

  const copy = new Error(message);
  copy.name = error.name;
  copy.stack = error.stack?.replace(error.message, message);
  // Extra fields, e.g. a database error's `code` or Drizzle's `query`.
  for (const [key, value] of Object.entries(error)) {
    (copy as unknown as LogContext)[key] = SENSITIVE_KEYS.has(key) ? REDACTED : value;
  }

  if (error.cause instanceof Error && depth < 5) {
    copy.cause = cleanError(error.cause, depth + 1);
  } else if (error.cause instanceof Error) {
    copy.cause = undefined; // too deep (or a loop): drop it rather than risk leaking
  } else {
    copy.cause = error.cause;
  }
  return copy;
}

function formatJson(level: LogLevel, time: Date, msg: string, fields: LogContext): string {
  const line = { level, time: time.toISOString(), msg, ...fields };
  try {
    return JSON.stringify(line, expandErrors);
  } catch {
    // Rare: a field can't become JSON (e.g. an object that contains itself).
    // Still log the message, just without the extra fields.
    return JSON.stringify({ level, time: time.toISOString(), msg });
  }
}

/**
 * JSON.stringify turns Error objects into {} (empty). This expands them so logs show
 * what went wrong and where. `...value` keeps extra fields, e.g. a database error `code`.
 */
function expandErrors(_key: string, value: unknown): unknown {
  if (value instanceof Error) {
    return {
      ...value,
      name: value.name,
      message: value.message,
      stack: value.stack,
      cause: value.cause,
    };
  }
  return value;
}

type Color = 'gray' | 'blue' | 'green' | 'yellow' | 'red' | 'magenta';

const LEVEL_COLOR: Record<LogLevel, Color> = {
  trace: 'gray',
  debug: 'blue',
  info: 'green',
  warn: 'yellow',
  error: 'red',
  fatal: 'magenta',
};

function formatPretty(level: LogLevel, time: Date, msg: string, fields: LogContext): string {
  const clock =
    time.toTimeString().slice(0, 8) + '.' + String(time.getMilliseconds()).padStart(3, '0');
  const label = styleText(LEVEL_COLOR[level], level.toUpperCase().padEnd(5));
  const head = `${styleText('dim', clock)} ${label} ${msg}`;

  if (Object.keys(fields).length === 0) return head;

  // util.inspect handles Errors (with stack), circular refs, Maps, etc. out of the box.
  const details = inspect(fields, { colors: process.stdout.isTTY, depth: 5, breakLength: 120 });
  return `${head} ${details}`;
}
