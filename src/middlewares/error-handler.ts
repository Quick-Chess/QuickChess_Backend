/**
 * The ONE place where errors become HTTP responses. Mounted last.
 *
 * Pipeline: anything thrown → normalize to AppError → log (bugs only) → send standard error body.
 *
 * Express 5 forwards both sync throws and rejected promises from async handlers here,
 * so route code can simply `throw new NotFoundError(...)`.
 */
import type { ErrorRequestHandler } from 'express';
import { ZodError } from 'zod';
import {
  AppError,
  BadRequestError,
  InternalError,
  ValidationError,
  buildErrorResponse,
  buildFieldIssues,
} from '../lib/errors/index.js';
import { logger as rootLogger } from '../lib/logger/index.js';
import { getRequestId } from '../lib/request-context/index.js';

const logger = rootLogger.child({ service: 'http' });

/**
 * Express's own middleware (e.g. the JSON body parser) throws errors shaped like
 * { status: 400, type: 'entity.parse.failed', expose: true }. Translate those into
 * AppErrors so they're not mistaken for bugs (500).
 */
interface HttpLikeError {
  status: number;
  type?: string;
  expose?: boolean;
  message: string;
}

const EXPRESS_ERROR_CODES: Record<string, string> = {
  'entity.parse.failed': 'INVALID_JSON',
  'entity.too.large': 'PAYLOAD_TOO_LARGE',
  'encoding.unsupported': 'UNSUPPORTED_ENCODING',
};

/**
 * True only for Express's own client errors: a 4xx status AND `expose: true`
 * (Express's marker for "safe to show the client"). A 4xx from anything else — e.g. an
 * outside API our code called — is OUR problem, so it falls through to a 500 and is
 * logged as a bug instead of being blamed on the client.
 */
function isClientHttpError(error: unknown): error is HttpLikeError {
  if (typeof error !== 'object' || error === null) return false;
  const { status, expose } = error as { status?: unknown; expose?: unknown };
  return typeof status === 'number' && status >= 400 && status < 500 && expose === true;
}

function convertToAppError(error: unknown): AppError {
  if (error instanceof AppError) return error;

  // A controller called schema.parse(...) and the input was wrong → 400 with a list of problems.
  if (error instanceof ZodError) {
    return new ValidationError('Request validation failed', buildFieldIssues(error, 'body'));
  }

  // Express could not decode part of the URL, e.g. /games/%E0 → the client's fault.
  // (Express marks this one with status 400 but WITHOUT `expose`, so it needs its own check.)
  if (error instanceof URIError && (error as { status?: unknown }).status === 400) {
    return new BadRequestError('Malformed URL', { code: 'MALFORMED_URL', cause: error });
  }

  if (isClientHttpError(error)) {
    return new AppError(error.message, error.status, {
      code: (error.type && EXPRESS_ERROR_CODES[error.type]) ?? 'BAD_REQUEST',
      cause: error,
    });
  }

  // Anything else is a bug (also a thrown string, number, plain object) → generic 500. The
  // original is kept as `cause`, so the log shows what happened. (A thrown null or undefined
  // never gets here: Express takes it as "no error".)
  return new InternalError('Internal server error', { cause: error });
}

// Express recognizes error handlers by their 4 parameters — `_next` must stay.
export const errorHandler: ErrorRequestHandler = (error, req, res, _next) => {
  const appError = convertToAppError(error);

  // Hand the error code to the request logger, so the request's ONE log line includes it:
  //   "request completed" { url: '/games/abc', status: 404, code: 'GAME_NOT_FOUND' }
  res.locals.errorCode = appError.code;

  // Bugs ALSO get their own line with full detail (error + stack + cause).
  // Expected errors (bad input, wrong password, ...) need nothing more than the request line.
  if (!appError.isOperational) {
    logger.error('unhandled error', { err: appError.cause ?? appError, path: req.originalUrl });
  }

  // If streaming already started, we can't send a JSON body anymore — just end the response.
  if (res.headersSent) {
    res.end();
    return;
  }

  res.status(appError.statusCode).json(buildErrorResponse(appError, getRequestId()));
};
