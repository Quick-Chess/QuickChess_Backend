/**
 * The app's logger: the only place that creates it. Everything else imports `logger` from here.
 */
import { getRequestContext } from '../request-context/index.js';
import { createConsoleLogger } from './console-logger.js';
import type { LogEntry, Logger } from './types.js';

let listener: ((entry: LogEntry) => void) | undefined;

/** Pass every log entry on to `newListener` too (services/logs.service.ts saves them). */
export function setLogListener(newListener: typeof listener): void {
  listener = newListener;
}

export const logger: Logger = createConsoleLogger({
  // Inside a request, every log line automatically gets that request's id, and the player's id
  // and name once they are known.
  contextProvider: () => {
    const context = getRequestContext();
    return context && { reqId: context.requestId, ...context.player };
  },
  onEntry: (entry) => listener?.(entry),
});

export type { Logger, LogContext, LogDetails, LogEntry, LogLevel } from './types.js';
