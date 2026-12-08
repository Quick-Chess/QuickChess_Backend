/**
 * Request context — per-request state built on Node's AsyncLocalStorage.
 *
 * How it works:
 *   - A middleware calls `runWithRequestContext({ requestId }, next)` when a request arrives.
 *   - Everything that runs for that request — sync code, awaits, timers, DB calls —
 *     sees THAT request's context (e.g. via `getRequestId()`).
 *   - Concurrent requests each have their own context; they never see each other's data.
 *   - Code running outside any request (startup, scripts) simply gets `undefined`.
 *
 * This module knows nothing about Express or the logger — it's a plain building block.
 * To carry more per-request data, add a field to the interface.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export interface RequestContext {
  requestId: string;
}

const storage = new AsyncLocalStorage<RequestContext>();

/**
 * Run `fn` (and everything it triggers asynchronously) inside the given context.
 * `<T>` = "returns whatever fn returns" — e.g. a Promise, so callers (tests) can await it.
 */
export function runWithRequestContext<T>(context: RequestContext, fn: () => T): T {
  return storage.run(context, fn);
}

/** The current request's id, or undefined when not inside a request. */
export function getRequestId(): string | undefined {
  return storage.getStore()?.requestId;
}
