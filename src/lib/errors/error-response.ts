/**
 * Converting errors into the API's error response shape (used by middlewares/error-handler.ts).
 *
 * Every error response from the API looks like this:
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
import type { AppError } from './app-error.js';

export interface ErrorResponseBody {
  error: {
    code: string;
    message: string;
    details?: unknown;
    requestId?: string;
  };
}

/**
 * Build the client-facing body. Non-operational errors get a generic message so that
 * internals (SQL errors, file paths, stack traces) never leak to clients.
 */
export function buildErrorResponse(error: AppError, requestId?: string): ErrorResponseBody {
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
