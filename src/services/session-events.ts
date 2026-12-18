/**
 * Session events — lets the auth service announce "this user logged out" without knowing who
 * listens (GitHub issue #2).
 *
 * The auth service emits; the WebSocket layer listens and closes that user's open connections.
 * This keeps services free of any WebSocket code (like game-events.ts).
 */
import { EventEmitter } from 'node:events';

const emitter = new EventEmitter();
const SESSION_ENDED = 'session-ended';

/** Announce that one of this user's logins ended (logout). */
export function emitSessionEnded(userId: string): void {
  emitter.emit(SESSION_ENDED, userId);
}

/** Listen for ended logins. Returns a function that stops listening. */
export function onSessionEnded(listener: (userId: string) => void): () => void {
  emitter.on(SESSION_ENDED, listener);
  return () => {
    emitter.off(SESSION_ENDED, listener);
  };
}
