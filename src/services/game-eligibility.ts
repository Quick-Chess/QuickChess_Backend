/**
 * Who may take a seat (GitHub issue #175): one game per player, waiting for an opponent or being
 * played, against a person or the computer. Pure rules: the caller (games.service.ts) passes the
 * player's current game (findCurrentGameOf, deadlines already checked) and applies the answer in
 * the same synchronous step, so two requests at once can't both pass.
 *
 * The server's limits (MAX_LIVE_GAMES, MAX_BOT_GAMES) are checked by the caller after these
 * rules, so a player who has a game is told where it is before being told the server is full.
 */
import { ConflictError } from '../lib/errors/index.js';
import type { Color, Game } from '../game/types.js';

/** What a join does: open the game unchanged, or take the empty seat of this color. */
export type JoinEligibility = { kind: 'rejoin' } | { kind: 'take-seat'; color: Color };

/**
 * Creating a game, against a person or the computer.
 *   409 GAME_IN_PROGRESS  the player already has a game; details: { gameId, status }
 */
export function createGameEligibility(currentGame: Game | undefined): void {
  if (currentGame) throw gameInProgress(currentGame);
}

/**
 * Joining a game, in this order:
 *   1. already a player in it (their own link, a refresh, another tab or device) → 'rejoin'
 *   2. 409 GAME_IN_PROGRESS  the player has another game; details: { gameId, status }
 *   3. 409 GAME_FULL         both seats are taken
 *   4. otherwise → 'take-seat' with the empty seat's color
 * The player's own game comes before GAME_FULL, so they are told where their game is.
 */
export function joinGameEligibility(
  game: Game,
  playerId: string,
  currentGame: Game | undefined,
): JoinEligibility {
  if (game.white?.playerId === playerId || game.black?.playerId === playerId) {
    return { kind: 'rejoin' };
  }
  if (currentGame) throw gameInProgress(currentGame);
  if (game.white === null) return { kind: 'take-seat', color: 'white' };
  if (game.black === null) return { kind: 'take-seat', color: 'black' };
  throw new ConflictError('This game already has two players', { code: 'GAME_FULL' });
}

/**
 * Watching a game as a spectator, or opening one that isn't yours (GET /games/:id, the
 * WebSocket): only for someone who has no game of their own (one game per player, #175). The
 * caller has already found that they are not a player in this game.
 *   409 GAME_IN_PROGRESS  the user has a game; details: { gameId, status }
 */
export function watchGameEligibility(currentGame: Game | undefined): void {
  if (currentGame) throw gameInProgress(currentGame);
}

/** 409 GAME_IN_PROGRESS pointing at the player's game, so the app can lead them to it. */
function gameInProgress(currentGame: Game): ConflictError {
  return new ConflictError('You already have a game: finish or cancel it first', {
    code: 'GAME_IN_PROGRESS',
    details: { gameId: currentGame.gameId, status: currentGame.status },
  });
}
