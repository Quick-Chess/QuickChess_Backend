/** The shape of a logger and its entries. */

export type LogLevel = 'info' | 'warn' | 'error' | 'fatal';

/** Structured key/value data attached to a log line, e.g. { userId: 42, err }. */
export type LogContext = Record<string, unknown>;

/** One log entry as saved in the database: one row of the `logs` table. */
export interface LogEntry {
  /** When it was logged (the `logged_at` column: the dashboard filters and groups by it). */
  loggedAt: Date;
  /** Everything else about it (the `details` JSON column). */
  details: LogDetails;
}

/** What is saved about an entry in the `details` JSON column (its time is in `loggedAt`). */
export interface LogDetails {
  level: LogLevel;
  /** Which part of the app wrote it: 'http', 'auth', 'games', … */
  service: string;
  message: string;
  /** What was known about who and what it was for (requestId, userId, …). Empty if nothing. */
  context: LogContext;
  /** Everything else about this entry. */
  data: LogContext;
}

type LogMethod = (message: string, context?: LogContext) => void;

export interface Logger {
  info: LogMethod;
  warn: LogMethod;
  error: LogMethod;
  fatal: LogMethod;

  /**
   * Returns a new logger that adds `bindings` to every line it writes.
   * e.g. logger.child({ service: 'db' }) or, per request, logger.child({ reqId }).
   */
  child(bindings: LogContext): Logger;
}
