/**
 * Session events: lets better-auth announce "this session ended, and why" without knowing who
 * listens (GitHub issues #2, #131).
 *
 * The rules (#131, PR #163):
 *   - one device per account: signing in (or up) ends the user's other sessions, whatever the
 *     device (website, Home Screen app, Android app);
 *   - a game connection is checked only when it connects. Running out of time never ends it while
 *     its game is waiting or in play (the player finishes the game);
 *   - the one thing that ends a game connection mid-game is the session being signed out: by
 *     "Log out" on that device, or by a sign-in on another device.
 *
 * better-auth's session hooks (src/auth/auth.ts) say why each session ended; the WebSocket layer
 * listens and closes that session's connections (ws-server.ts). This keeps services free of any
 * WebSocket code (like game-events.ts).
 */
import { createHash } from 'node:crypto';
import { EventEmitter } from 'node:events';

const emitter = new EventEmitter();
const SESSION_ENDED = 'session-ended';

/**
 * Why a session ended:
 *   signed_out           "Log out" on its device
 *   signed_in_elsewhere  the user signed in on another device (one device per account)
 *   expired              it ran out (better-auth deletes an expired session when it reads it)
 *   banned               an admin banned the user (GitHub issue #133)
 *   account_deleted      the user deleted their account (GitHub issue #17)
 *   ended                ended any other way (an admin ended the user's sessions)
 */
export type SessionEndReason =
  'signed_out' | 'signed_in_elsewhere' | 'expired' | 'banned' | 'account_deleted' | 'ended';

/** The session that ended, whose it was, and why. */
export interface EndedSession {
  userId: string;
  sessionId: string;
  reason: SessionEndReason;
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

// ── Why a session is about to end ────────────────────────────────────────────
// better-auth's delete hook only gets the deleted row, not why it was deleted. Whoever deletes a
// session on purpose says why first (keyed by a hash of its token); the hook takes it. A deletion
// nobody announced is better-auth's own: an expired session found while reading it.

/** How long an announced reason waits for its deletion (it normally follows at once). */
const ANNOUNCED_REASON_TTL_MS = 60_000;

const announced = new Map<string, { reason: SessionEndReason; at: number }>();

export const hashSessionToken = (token: string) =>
  createHash('sha256').update(token).digest('base64url');

/** This session (by its token) is about to be deleted, for this reason. */
export function announceSessionEnd(token: string, reason: SessionEndReason): void {
  const now = Date.now();
  for (const [key, entry] of announced) {
    if (now - entry.at > ANNOUNCED_REASON_TTL_MS) announced.delete(key);
  }
  announced.set(hashSessionToken(token), { reason, at: now });
}

/** Why this deleted session ended: what was announced, else expired or ended (by its end time). */
export function takeSessionEndReason(token: string, expiresAt: Date): SessionEndReason {
  const key = hashSessionToken(token);
  const entry = announced.get(key);
  announced.delete(key);
  if (entry) return entry.reason;
  return expiresAt.getTime() <= Date.now() ? 'expired' : 'ended';
}

// ── Sessions replaced by a sign-in on another device ────────────────────────
// So the old device can be told why it is signed out (401 SIGNED_IN_ELSEWHERE, the WebSocket's
// "Signed in on another device") instead of a bare "not signed in". Kept in memory until the
// session would have run out anyway; a restart forgets them (then it is a plain 401).

const replaced = new Map<string, number>();

/** This session (by its token) was ended by a sign-in on another device. */
export function rememberReplacedSession(token: string, expiresAt: Date): void {
  const now = Date.now();
  for (const [key, until] of replaced) if (until <= now) replaced.delete(key);
  replaced.set(hashSessionToken(token), expiresAt.getTime());
}

/** Was this token's session ended by a sign-in on another device (and not yet run out)? */
export function wasReplacedBySignInElsewhere(token: string): boolean {
  const until = replaced.get(hashSessionToken(token));
  return until !== undefined && until > Date.now();
}

/** For tests: forget announced reasons and replaced sessions. */
export function clearSessionEndRecords(): void {
  announced.clear();
  replaced.clear();
}
