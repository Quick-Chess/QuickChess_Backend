/**
 * Turns the extra arguments of a better-auth log call (src/auth/auth.ts) into this project's log
 * context, so the logger's redaction applies to them (GitHub issue #130, PR #140 review).
 *
 * The logger hides secrets only in top-level fields and in errors (lib/logger/console-logger.ts),
 * so arguments must not stay nested:
 *   - the first Error becomes `err` (cleaned by the logger, causes included);
 *   - plain objects are spread to the top level (e.g. { accessToken } → redacted);
 *   - anything else (strings, numbers, more errors, arrays) is kept in order under `args`.
 */
import type { LogContext } from '../lib/logger/types.js';

export function buildLogContext(args: readonly unknown[]): LogContext | undefined {
  const context: LogContext = {};
  const rest: unknown[] = [];
  for (const arg of args) {
    if (arg instanceof Error && !('err' in context)) context.err = arg;
    else if (isPlainObject(arg)) Object.assign(context, arg);
    else rest.push(arg);
  }
  if (rest.length) context.args = rest;
  return Object.keys(context).length ? context : undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const prototype: unknown = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}
