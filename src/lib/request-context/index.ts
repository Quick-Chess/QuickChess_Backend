/**
 * Request context — per-request state built on Node's AsyncLocalStorage.
 *
 * How it works:
 *   - A middleware calls `runWithRequestContext({ requestId }, next)` when a request arrives.
 *   - Everything that runs for that request — sync code, awaits, timers, DB calls —
 *     sees THAT request's context (e.g. via `getRequestId()`).
 *   - Concurrent requests each have their own context; they never see each other's data.
 *   - Code running outside any request (startup, scripts) simply gets `undefined`.
 */
import { AsyncLocalStorage } from 'node:async_hooks';

export interface RequestContext {
  requestId: string;
  /** Who is calling, once known (for the logs). */
  player?: PlayerLogFields;
}

export interface PlayerLogFields {
  userId: string;
  username: string;
}

const storage = new AsyncLocalStorage<RequestContext>();

/** Run `fn` (and everything it triggers asynchronously) inside the given context. */
export function runWithRequestContext<T>(context: RequestContext, fn: () => T): T {
  return storage.run(context, fn);
}

/** The current request's context, or undefined when not inside a request. */
export function getRequestContext(): Readonly<RequestContext> | undefined {
  return storage.getStore();
}

/** Remember who is calling; every log entry of this request from now on says so. */
export function setRequestPlayer(player: PlayerLogFields): void {
  const context = storage.getStore();
  if (context) context.player = player;
}

/** The current request's id, or undefined when not inside a request. */
export function getRequestId(): string | undefined {
  return storage.getStore()?.requestId;
}
