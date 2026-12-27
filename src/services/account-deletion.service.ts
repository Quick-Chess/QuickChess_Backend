/**
 * Deleting an account (GitHub issue #17): what better-auth's delete (POST /api/auth/delete-user,
 * src/auth/auth.ts) checks and does before and after it removes the user row.
 *
 *   findDeletionRefusal(user)   why this account can't be deleted now, or null:
 *                                 403 ADMIN_CANNOT_BE_DELETED  an admin: the default admin
 *                                     would be created again from .env at the next start
 *                                 409 GAME_IN_PROGRESS  any game in memory (waiting, against a
 *                                     person or the computer); details: { gameId, status }
 *                                 409 CONNECTED_TO_GAME  any open WebSocket connection, playing
 *                                     or watching (GitHub issue #216); details: { gameId, role }
 *                               Checked again just before the user row is deleted (auth.ts).
 *   prepareGamesDetach(userId)  before the user row is deleted: waits for game saves still
 *                               running, then notes the ids of the account's saved games
 *   detachPreparedGames(userId) after the row is gone: deletes its games against the computer
 *                               and renames it "Deleted player" in its games against people
 *
 * Nothing is changed before the user row is deleted, so a deletion that fails leaves the account
 * as it was (PR #214 review). The games are found by id because the database clears their user
 * ids with the row (on delete set null).
 *
 * Deletion never ends a game and never closes a connection: it needs WebSocket clearance (#216).
 * A player with a game, or anyone with a game page open, is refused, so nothing in memory belongs
 * to them. A game that ended a moment before is out of memory but may still be saving, hence the
 * wait. A game created in the 5 minutes after the deletion (the session cookie cache, auth.ts
 * SESSION) can't be played (the WebSocket reads the database) and is saved without the account
 * (game-records.service.ts, insertFinishedGameSafely).
 */
import { ADMIN_ROLE } from '../auth/auth.js';
import type { GameStatus } from '../game/types.js';
import { logger as rootLogger } from '../lib/logger/index.js';
import { getGamesRepository, type GamesToDetach } from '../repositories/games.repository.js';
import { DELETED_PLAYER_NAME, waitForGameSaves } from './game-records.service.js';
import { gameManager } from './game-manager.js';
import { findConnectionOf, type ConnectionRole } from '../websocket/connections.js';

const logger = rootLogger.child({ service: 'account-deletion' });

/** A refused deletion, as better-auth answers it: HTTP status name, code, message, details. */
export interface DeletionRefusal {
  status: 'FORBIDDEN' | 'CONFLICT';
  code: 'ADMIN_CANNOT_BE_DELETED' | 'GAME_IN_PROGRESS' | 'CONNECTED_TO_GAME';
  message: string;
  details?: { gameId: string; status: GameStatus } | { gameId: string; role: ConnectionRole };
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
  const game = gameManager.getCurrentGameSummary(user.id);
  if (game) {
    return {
      status: 'CONFLICT',
      code: 'GAME_IN_PROGRESS',
      message: 'You have a game: finish or cancel it before deleting your account',
      details: { gameId: game.gameId, status: game.status },
    };
  }
  // WebSocket clearance (#216): watching a game (or any page with a game open) refuses it too.
  const connection = findConnectionOf(user.id);
  if (connection) {
    return {
      status: 'CONFLICT',
      code: 'CONNECTED_TO_GAME',
      message: 'You have a game open: leave the game page before deleting your account',
      details: connection,
    };
  }
  return null;
}

/** The games noted by prepareGamesDetach, by user id, until detachPreparedGames takes them. */
const pendingDetaches = new Map<string, GamesToDetach>();

/**
 * Before the account's row is deleted: the ids of its saved games, while they still point to it.
 * Waits for saves still running first, so a game that ended a moment ago is included. Changes
 * nothing. (A deletion that then fails leaves the note; the next attempt replaces it.)
 */
export async function prepareGamesDetach(userId: string): Promise<void> {
  await waitForGameSaves();
  pendingDetaches.set(userId, await getGamesRepository().findGamesToDetach(userId));
}

/**
 * After the account's row is gone: its games against the computer deleted, "Deleted player" in
 * its games against people. Never throws: the account is already deleted, so a failure is logged
 * (with the game ids, to fix by hand) and the deletion still succeeds.
 */
export async function detachPreparedGames(userId: string): Promise<void> {
  const games = pendingDetaches.get(userId);
  pendingDetaches.delete(userId);
  if (!games) return;
  try {
    const { renamed, deleted } = await getGamesRepository().detachGames(games, DELETED_PLAYER_NAME);
    logger.info('saved games detached from a deleted account', { userId, renamed, deleted });
  } catch (error) {
    logger.error('saved games not detached from a deleted account', {
      userId,
      ...games,
      err: error,
    });
  }
}
