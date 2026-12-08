/**
 * The logging CONTRACT. Application code depends only on this interface,
 * never on a concrete implementation (console, pino, winston, ...).
 * Swapping the implementation later = change `index.ts`, nothing else.
 */

export type LogLevel = 'trace' | 'debug' | 'info' | 'warn' | 'error' | 'fatal';

/** Structured key/value data attached to a log line, e.g. { userId: 42, err }. */
export type LogContext = Record<string, unknown>;

type LogMethod = (message: string, context?: LogContext) => void;

export interface Logger {
  trace: LogMethod;
  debug: LogMethod;
  info: LogMethod;
  warn: LogMethod;
  error: LogMethod;
  fatal: LogMethod;

  /**
   * Returns a new logger that adds `bindings` to every line it writes.
   * e.g. logger.child({ module: 'db' }) or, per request, logger.child({ reqId }).
   */
  child(bindings: LogContext): Logger;
}
