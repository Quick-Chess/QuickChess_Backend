/**
 * Converting errors into the API's error response shape.
 *
 * Pure functions, no Express — the error handler (middlewares/error-handler.ts) calls
 * these, and so could a future CLI, queue worker, or test.
 *
 * Response shape (every error response from the API looks like this):
 *
 *   {
 *     "error": {
 *       "code": "GAME_NOT_FOUND",
 *       "message": "Game not found",
 *       "details": [...],          // optional
 *       "requestId": "abc-123"     // optional, added by the HTTP layer
 *     }
 *   }
 */
import { AppError } from './app-error.js';
import { InternalError } from './http-errors.js';

export interface ErrorResponseBody {
  error: {
    code: string;
    message: string;
    details?: unknown;
    requestId?: string;
  };
}

/**
 * Normalize ANYTHING that was thrown into an AppError.
 * JavaScript lets you `throw` any value (strings, objects, undefined) — this makes
 * downstream code deal with exactly one type.
 */
export function toAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;
  // Unknown error = assume a bug. Keep the original as `cause` so logs show what happened.
  return new InternalError('Internal server error', { cause: error });
}

/**
 * Build the client-facing body. Non-operational errors get a generic message so that
 * internals (SQL errors, file paths, stack traces) never leak to clients.
 */
export function toErrorResponse(error: AppError, requestId?: string): ErrorResponseBody {
  const safe = error.isOperational;

  const body: ErrorResponseBody = {
    error: {
      code: safe ? error.code : 'INTERNAL_ERROR',
      message: safe ? error.message : 'Internal server error',
    },
  };

  if (safe && error.details !== undefined) body.error.details = error.details;
  if (requestId) body.error.requestId = requestId;

  return body;
}
