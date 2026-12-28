/**
 * Deleting an account (GitHub issue #17): what better-auth's delete (POST /api/auth/delete-user,
 * src/auth/auth.ts) checks and does before and after it removes the user row.
 *
 *   findDeletionRefusal(user)   why this account can't be deleted now, or null:
 *                                 403 ADMIN_CANNOT_BE_DELETED  an admin: the default admin
 *                                     would be created again from .env at the next start
 *                                 409 GAME_IN_PROGRESS  any game in memory with them: waiting,
 *                                     being played (against a person or the computer), or
 *                                     finished and still being saved (#232); details:
 *                                     { gameId, status }
 *                                 409 CONNECTED_TO_GAME  any open WebSocket connection, playing
 *                                     or watching (GitHub issue #216); details: { gameId, role }
 *                               Checked again just before the user row is deleted (auth.ts).
 *   deleteBotGamesOf(userId)    before the user row is deleted (#232): deletes the account's
 *                               saved games against the computer. Its games against people are
 *                               kept as they are: the database clears its user id with the row
 *                               (on delete set null) and its side keeps its name.
 *
 * If better-auth's delete then fails, the account stays without its games against the computer;
 * a retry completes the deletion.
 *
 * Deletion never ends a game and never closes a connection: it needs WebSocket clearance (#216).
 * A player with a game in memory (a finished one still being saved too), or anyone with a game
 * page open, is refused, so nothing in memory belongs to them. A game created in the 5 minutes after the deletion (the session cookie cache, auth.ts
 * SESSION) can't be played (the WebSocket reads the database) and is saved without the account
 * (game-records.service.ts, insertFinishedGameSafely).
 */
import { ADMIN_ROLE } from '../auth/auth.js';
import type { GameStatus } from '../game/types.js';
import { logger as rootLogger } from '../lib/logger/index.js';
import { getGamesRepository } from '../repositories/games.repository.js';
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
  const game = gameManager.findGameInMemoryOf(user.id);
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

/**
 * Before the account's row is deleted (#232): its saved games against the computer are deleted.
 * Its games against people are kept as they are.
 */
export async function deleteBotGamesOf(userId: string): Promise<void> {
  const deleted = await getGamesRepository().deleteBotGamesOf(userId);
  logger.info('games against the computer deleted for an account deletion', { userId, deleted });
}
