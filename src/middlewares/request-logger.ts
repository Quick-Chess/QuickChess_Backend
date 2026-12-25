/**
 * Logs one line per request when the response is done:
 *   "request completed" { method, url, status, durationMs }   (+ reqId and player, automatically)
 *   (+ code, e.g. 'GAME_NOT_FOUND', when the request failed — set by the error handler)
 *
 * Level follows the outcome: 5xx → error, 4xx → warn, otherwise info.
 * If the client disconnects before we respond, it's logged as "request aborted".
 * Successful /health checks are not logged: they can be called every few seconds and would
 * bury the real traffic. Same for the admin dashboard: looking at the logs would add to them.
 *
 * Every other finished request also goes into the Insights numbers (GitHub issue #106): status,
 * time and client, in memory. /health, /admin and /insights itself are left out of those.
 */
import type { RequestHandler } from 'express';
import { readClientKind } from '../lib/auth/app-client.js';
import { logger as rootLogger, type LogContext } from '../lib/logger/index.js';
import { recordRequest } from '../services/insights/live-metrics.js';

const logger = rootLogger.child({ service: 'http' });

export const requestLogger: RequestHandler = (req, res, next) => {
  const start = Date.now();

  // 'close' fires both on normal completion and on client disconnect.
  res.once('close', () => {
    if (res.writableFinished && !isUncountedPath(req.originalUrl)) {
      recordRequest({
        status: res.statusCode,
        durationMs: Date.now() - start,
        client: readClientKind(req.headers).client,
      });
    }
    const succeeded = res.writableFinished && res.statusCode < 400;
    if (succeeded && isUnloggedPath(req.originalUrl)) return;

    const fields: LogContext = {
      method: req.method,
      url: req.originalUrl,
      status: res.statusCode,
      // The client's IP, also behind nginx (trust proxy, app.ts, GitHub issue #6). Note: IPs
      // can count as personal data (e.g. GDPR) — check your retention policy for logs.
      ip: req.ip,
      durationMs: Date.now() - start,
    };
    // Set by the error handler when the request failed, e.g. 'GAME_NOT_FOUND'.
    if (res.locals.errorCode) fields.code = res.locals.errorCode;

    if (!res.writableFinished) {
      logger.warn('request aborted', fields);
    } else if (res.statusCode >= 500) {
      logger.error('request completed', fields);
    } else if (res.statusCode >= 400) {
      logger.warn('request completed', fields);
    } else {
      logger.info('request completed', fields);
    }
  });

  next();
};

/** Successful requests to these paths are not logged (see the top of this file). */
function isUnloggedPath(url: string): boolean {
  return url.startsWith('/health') || url.startsWith('/admin');
}

/** Requests left out of the Insights numbers: checks, the dashboard, and looking at Insights. */
function isUncountedPath(url: string): boolean {
  return isUnloggedPath(url) || url.startsWith('/insights');
}
