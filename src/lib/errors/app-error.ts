/**
 * AppError — the base class for every error the application throws ON PURPOSE.
 *
 * It carries everything needed to build an HTTP response, without depending on Express:
 *   - statusCode     → HTTP status (404, 400, ...)
 *   - code           → stable, machine-readable string for clients ("GAME_NOT_FOUND")
 *   - details        → optional extra data (e.g. per-field validation issues)
 *   - isOperational  → true  = expected failure (bad input, missing record) → safe to show
 *                      false = bug / unexpected state → hide message, log loudly
 */

export interface AppErrorOptions {
  /** Machine-readable code. Each subclass provides a default; override for specificity. */
  code?: string;
  /** Extra, client-safe data about the error. */
  details?: unknown;
  /** The underlying error that caused this one (preserved for logs, never sent to clients). */
  cause?: unknown;
  /** Defaults to true. Set false for errors that indicate a bug. */
  isOperational?: boolean;
}

export class AppError extends Error {
  readonly statusCode: number;
  readonly code: string;
  readonly details: unknown;
  readonly isOperational: boolean;

  constructor(message: string, statusCode = 500, options: AppErrorOptions = {}) {
    // Native `cause` support (ES2022): stack traces and util.inspect show the chain.
    super(message, { cause: options.cause });

    // `new.target` is the class actually being constructed, so subclasses get
    // their own name ("NotFoundError") without each one setting it manually.
    this.name = new.target.name;
    this.statusCode = statusCode;
    this.code = options.code ?? 'INTERNAL_ERROR';
    this.details = options.details;
    this.isOperational = options.isOperational ?? true;
  }
}
