/**
 * Logs one line per request when the response is done:
 *   "request completed" { method, url, status, durationMs }   (+ reqId, automatically)
 *   (+ code, e.g. 'INVALID_CREDENTIALS', when the request failed — set by the error handler)
 *
 * Level follows the outcome: 5xx → error, 4xx → warn, otherwise info.
 * If the client disconnects before we respond, it's logged as "request aborted".
 * Successful /health checks log at debug (hidden by default): load balancers call them
 * every few seconds, and they would bury the real traffic.
 */
import type { RequestHandler } from 'express';
import { logger, type LogContext } from '../lib/logger/index.js';

export const requestLogger: RequestHandler = (req, res, next) => {
  const start = Date.now();

  // 'close' fires both on normal completion and on client disconnect.
  res.once('close', () => {
    const fields: LogContext = {
      method: req.method,
      url: req.originalUrl,
      status: res.statusCode,
      // Real client IP only if TRUST_PROXY is set correctly. Note: IPs can count as
      // personal data (e.g. GDPR) — check your retention policy for logs.
      ip: req.ip,
      durationMs: Date.now() - start,
    };
    // Set by the error handler when the request failed, e.g. 'INVALID_CREDENTIALS'.
    if (res.locals.errorCode) fields.code = res.locals.errorCode;

    if (!res.writableFinished) {
      logger.warn('request aborted', fields);
    } else if (res.statusCode >= 500) {
      logger.error('request completed', fields);
    } else if (res.statusCode >= 400) {
      logger.warn('request completed', fields);
    } else if (req.originalUrl.startsWith('/health')) {
      logger.debug('request completed', fields);
    } else {
      logger.info('request completed', fields);
    }
  });

  next();
};
