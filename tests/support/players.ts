/**
 * Test players: logged-in users made without going through sign-up (no bcrypt, so tests stay
 * fast). The account is stored in the in-memory users repository; `cookie` is the session
 * cookie a browser would send (`.set('Cookie', alice.cookie)`).
 */
import type { Player } from '../../src/game/types.js';
import { createAccessToken } from '../../src/lib/auth/tokens.js';
import { memoryUsersRepository } from './memory-repositories.js';

export interface TestPlayer extends Player {
  cookie: string;
}

let created = 0;

/** A new account and its session cookie. Names are unique unless one is given. */
export async function createTestPlayer(name = `player${++created}`): Promise<TestPlayer> {
  const user = await memoryUsersRepository.createUser({
    username: name,
    email: `${name}@example.com`,
    passwordHash: 'not-a-real-hash',
  });
  const accessToken = await createAccessToken({ userId: user.id, username: user.username });
  return { playerId: user.id, name: user.username, cookie: `qc_access=${accessToken}` };
}
