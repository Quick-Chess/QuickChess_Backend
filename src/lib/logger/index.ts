/**
 * Logger composition point — the ONLY place that decides which implementation is used
 * and how it is configured. Everything else does:
 *
 *   import { logger } from '../lib/logger/index.js';
 *
 * To switch to pino/winston later: write an adapter that returns a `Logger`, change this file.
 */
import { env, isProduction, isTest } from '../../config/env.js';
import { getRequestId } from '../request-context/index.js';
import { createConsoleLogger } from './console-logger.js';
import type { Logger } from './types.js';

function defaultLevel() {
  if (isProduction) return 'info';
  if (isTest) return 'warn'; // keep test output quiet, but still surface problems
  return 'debug';
}

export const logger: Logger = createConsoleLogger({
  level: env.LOG_LEVEL ?? defaultLevel(),
  format: env.LOG_FORMAT ?? (isProduction ? 'json' : 'pretty'),
  // Inside a request, every log line automatically gets that request's id.
  contextProvider: () => {
    const reqId = getRequestId();
    return reqId ? { reqId } : undefined;
  },
});

export type { Logger, LogContext, LogLevel } from './types.js';
