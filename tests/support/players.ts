/**
 * Test players: signed-in users made without going through sign-up (no bcrypt, so tests stay
 * fast). The account and its better-auth session are stored in the tests' in-memory better-auth
 * (test-auth.ts); `cookie` is the session cookie a browser would send
 * (`.set('Cookie', alice.cookie)`).
 */
import type { Player } from '../../src/game/types.js';
import { createUserWithSession } from './test-auth.js';

export interface TestPlayer extends Player {
  cookie: string;
  /** better-auth's id of the player's session (its WebSocket connections close when it ends). */
  sessionId: string;
}

let created = 0;

/** A new account and its session cookie. Names are unique unless one is given. */
export async function createTestPlayer(name = `player${++created}`): Promise<TestPlayer> {
  const { userId, sessionId, cookie } = await createUserWithSession(name);
  return { playerId: userId, name, cookie, sessionId };
}

/** A signed-in admin (role 'admin', GitHub issue #133): a player who may also use /admin. */
export async function createTestAdmin(name = `admin${++created}`): Promise<TestPlayer> {
  const { userId, sessionId, cookie } = await createUserWithSession(name, { role: 'admin' });
  return { playerId: userId, name, cookie, sessionId };
}
