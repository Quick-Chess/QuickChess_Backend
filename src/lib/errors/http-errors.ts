/**
 * Concrete error classes for common failure cases.
 *
 * Each class fixes the HTTP status and a default code; callers supply the message
 * and optionally a more specific code:
 *
 *   throw new NotFoundError('Game not found', { code: 'GAME_NOT_FOUND' });
 *
 * Adding a new kind of error = add one class here. Nothing else changes —
 * the error handler (middlewares/error-handler.ts) reads statusCode/code from the instance.
 */
import type { ZodError } from 'zod';
import { AppError, type AppErrorOptions } from './app-error.js';

/** 400 — the request is malformed (bad JSON, missing header, wrong format). */
export class BadRequestError extends AppError {
  constructor(message = 'Bad request', options: AppErrorOptions = {}) {
    super(message, 400, { code: 'BAD_REQUEST', ...options });
  }
}

/** One problem with one input field — used in ValidationError.details. */
export interface FieldIssue {
  /** Which field has the problem, e.g. "username", or "body" for the whole body. */
  path: string;
  message: string;
}

/**
 * zod's problems as FieldIssues: ['moves', 1] → "moves.1". An empty path means the whole input
 * is wrong (missing, or not a JSON object), reported as `wholeInputName` ("body", "message").
 */
export function buildFieldIssues(error: ZodError, wholeInputName: string): FieldIssue[] {
  return error.issues.map((issue) => ({
    path: issue.path.length > 0 ? issue.path.map(String).join('.') : wholeInputName,
    message: issue.message,
  }));
}

/** 400 — the request is well-formed but its data fails validation rules. */
export class ValidationError extends AppError {
  constructor(
    message = 'Validation failed',
    issues: FieldIssue[] = [],
    options: AppErrorOptions = {},
  ) {
    super(message, 400, { code: 'VALIDATION_ERROR', ...options, details: issues });
  }
}

/** 401 — not authenticated (no / invalid credentials). */
export class UnauthorizedError extends AppError {
  constructor(message = 'Authentication required', options: AppErrorOptions = {}) {
    super(message, 401, { code: 'UNAUTHORIZED', ...options });
  }
}

/** 403 — authenticated, but not allowed to do this. */
export class ForbiddenError extends AppError {
  constructor(
    message = 'You do not have permission to perform this action',
    options: AppErrorOptions = {},
  ) {
    super(message, 403, { code: 'FORBIDDEN', ...options });
  }
}

/** 404 — the resource (or route) does not exist. */
export class NotFoundError extends AppError {
  constructor(message = 'Resource not found', options: AppErrorOptions = {}) {
    super(message, 404, { code: 'NOT_FOUND', ...options });
  }
}

/** 409 — conflicts with current state (duplicate email, version mismatch). */
export class ConflictError extends AppError {
  constructor(message = 'Resource conflict', options: AppErrorOptions = {}) {
    super(message, 409, { code: 'CONFLICT', ...options });
  }
}

/** 503 — the server can't take this on right now (e.g. at its live game limit); try later. */
/** 426 — the app is too old for this API: update it (GitHub issue #100). */
export class UpgradeRequiredError extends AppError {
  constructor(details: { minVersion: string; downloadUrl: string }) {
    super('This version of the app is too old. Please update it.', 426, {
      code: 'UPGRADE_REQUIRED',
      details,
    });
  }
}

/** 429 — too many requests of one kind in a short time; try again later. */
export class TooManyRequestsError extends AppError {
  constructor(message = 'Too many requests', options: AppErrorOptions = {}) {
    super(message, 429, { code: 'RATE_LIMITED', ...options });
  }
}

/** 502 — an outside service this server called refused the request or could not be reached. */
export class BadGatewayError extends AppError {
  constructor(message = 'Bad gateway', options: AppErrorOptions = {}) {
    super(message, 502, { code: 'BAD_GATEWAY', ...options });
  }
}

export class ServiceUnavailableError extends AppError {
  constructor(message = 'Service unavailable', options: AppErrorOptions = {}) {
    super(message, 503, { code: 'SERVICE_UNAVAILABLE', ...options });
  }
}

/**
 * 500 — something went wrong that is NOT the client's fault.
 * Non-operational: its message is never shown to clients.
 */
export class InternalError extends AppError {
  constructor(message = 'Internal server error', options: AppErrorOptions = {}) {
    // isOperational is set AFTER ...options, so it is always false, whatever is passed in.
    super(message, 500, { code: 'INTERNAL_ERROR', ...options, isOperational: false });
  }
}
