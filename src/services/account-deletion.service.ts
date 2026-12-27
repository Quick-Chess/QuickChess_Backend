/**
 * Deleting an account (GitHub issue #17): what better-auth's delete (POST /api/auth/delete-user,
 * src/auth/auth.ts) checks and does before it removes the user row.
 *
 *   findDeletionRefusal(user)   why this account can't be deleted now, or null:
 *                                 403 ADMIN_CANNOT_BE_DELETED  an admin: the default admin
 *                                     would be created again from .env at the next start
 *                                 409 GAME_IN_PROGRESS  any game in memory (waiting, against a
 *                                     person or the computer); details: { gameId, status }
 *   detachSavedGames(userId)    after the sessions are ended: waits for game saves still
 *                               running, then deletes the account's games against the computer
 *                               and renames it "Deleted player" in its games against people
 *
 * Deletion never ends a game: a player with a game is refused, so nothing in memory belongs to
 * them. A game that ended a moment before is out of memory but may still be saving, hence the
 * wait. A game created in the 5 minutes after the deletion (the session cookie cache, auth.ts
 * SESSION) can't be played (the WebSocket reads the database) and is saved without the account
 * (game-records.service.ts, insertFinishedGameSafely).
 */
import { ADMIN_ROLE } from '../auth/auth.js';
import type { GameStatus } from '../game/types.js';
import { logger as rootLogger } from '../lib/logger/index.js';
import { getGamesRepository } from '../repositories/games.repository.js';
import { DELETED_PLAYER_NAME, waitForGameSaves } from './game-records.service.js';
import { getCurrentGameOf } from './games.service.js';

const logger = rootLogger.child({ service: 'account-deletion' });

/** A refused deletion, as better-auth answers it: HTTP status name, code, message, details. */
export interface DeletionRefusal {
  status: 'FORBIDDEN' | 'CONFLICT';
  code: 'ADMIN_CANNOT_BE_DELETED' | 'GAME_IN_PROGRESS';
  message: string;
  details?: { gameId: string; status: GameStatus };
}

/** Why this account can't be deleted now, or null if it can. */
export function findDeletionRefusal(user: {
  id: string;
  role?: string | null;
}): DeletionRefusal | null {
  if (user.role === ADMIN_ROLE) {
    return {
      status: 'FORBIDDEN',
      code: 'ADMIN_CANNOT_BE_DELETED',
      message: "Admin accounts can't be deleted",
    };
  }
  const game = getCurrentGameOf(user.id);
  if (game) {
    return {
      status: 'CONFLICT',
      code: 'GAME_IN_PROGRESS',
      message: 'You have a game: finish or cancel it before deleting your account',
      details: { gameId: game.gameId, status: game.status },
    };
  }
  return null;
}

/**
 * The account's saved games, before its row is deleted: games against the computer deleted,
 * "Deleted player" in games against people. Waits for saves still running first, so a game that
 * ended a moment ago is included.
 */
export async function detachSavedGames(userId: string): Promise<void> {
  await waitForGameSaves();
  const { renamed, deleted } = await getGamesRepository().detachSavedGamesOf(
    userId,
    DELETED_PLAYER_NAME,
  );
  logger.info('saved games detached from a deleted account', { userId, renamed, deleted });
}
