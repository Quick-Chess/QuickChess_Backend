/**
 * Session events: lets better-auth announce "this session ended" without knowing who listens
 * (GitHub issues #2, #131).
 *
 * better-auth's session hook (src/auth/auth.ts) emits for every deleted session (sign-out now;
 * later "log out everywhere", a password change, a ban); the WebSocket layer listens and closes
 * that session's open connections. The user's other devices keep theirs. This keeps services
 * free of any WebSocket code (like game-events.ts).
 */
import { EventEmitter } from 'node:events';

const emitter = new EventEmitter();
const SESSION_ENDED = 'session-ended';

/** The session that ended, and whose it was. */
export interface EndedSession {
  userId: string;
  sessionId: string;
  /**
   * It had already run out: better-auth deletes an expired session when it is read (e.g. the
   * WebSocket heartbeat's check). Otherwise it was ended early (signed out).
   */
  expired: boolean;
}

/** Announce that a session ended. */
export function emitSessionEnded(session: EndedSession): void {
  emitter.emit(SESSION_ENDED, session);
}

/** Listen for ended sessions. Returns a function that stops listening. */
export function onSessionEnded(listener: (session: EndedSession) => void): () => void {
  emitter.on(SESSION_ENDED, listener);
  return () => {
    emitter.off(SESSION_ENDED, listener);
  };
}
