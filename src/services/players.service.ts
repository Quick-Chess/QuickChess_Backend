/**
 * Players: whoever plays a game, a guest or a logged-in user.
 *
 * Games and the WebSocket accept either kind of token:
 *   guest token → looked up among the guests (in memory)
 *   login token → a signed JWT; checked, then the account is looked up (users table)
 * Both become the same `Player` shape, so the game code doesn't care which kind it is.
 */
import type { Player } from '../game/types.js';
import { verifyLoginToken } from '../lib/auth/tokens.js';
import { UnauthorizedError } from '../lib/errors/index.js';
import { findUserById } from '../repositories/users.repository.js';
import { getUser, type PublicUser } from './auth.service.js';
import { findGuestById, findGuestByToken, type Guest } from './guests.service.js';

/** What GET /me returns: who the token belongs to. */
export type Profile = { kind: 'user'; user: PublicUser } | { kind: 'guest'; guest: Guest };

export function guestPlayer(guest: Guest): Player {
  return { playerId: guest.guestId, name: guest.name, kind: 'guest' };
}

/** The full account or guest behind `player` (GET /me). */
export async function getProfile(player: Player): Promise<Profile> {
  if (player.kind === 'user') return { kind: 'user', user: await getUser(player.playerId) };

  const guest = findGuestById(player.playerId);
  // Only if the guest vanished between the token check and here.
  if (!guest) throw new UnauthorizedError('Unknown or expired token', { code: 'INVALID_TOKEN' });
  return { kind: 'guest', guest };
}

/** The player this token belongs to, or undefined if it is unknown, expired or invalid. */
export async function findPlayerByToken(token: string): Promise<Player | undefined> {
  const guest = findGuestByToken(token);
  if (guest) return guestPlayer(guest);

  let userId: string;
  try {
    userId = await verifyLoginToken(token);
  } catch {
    return undefined;
  }
  const user = await findUserById(userId);
  return user && { playerId: user.id, name: user.username, kind: 'user' };
}
