/**
 * Taking the empty seat of a waiting game in tests. Since GitHub issue #222 a player joins with the
 * WebSocket message 'join' (tests/integration/websocket covers it); tests that only need the game
 * started call the same GameManager method the message calls.
 */
import { AppError } from '../../src/lib/errors/index.js';
import { gameManager } from '../../src/services/game-manager.js';
import type { Player } from '../../src/game/types.js';

/** Seat `player` in the game's empty seat (the game starts). Throws as joinAsPlayer does. */
export function takeSeat(gameId: string, player: Player): void {
  gameManager.joinAsPlayer(gameId, { playerId: player.playerId, name: player.name });
}

/** takeSeat, with a refusal as the HTTP error body it would have been ({ status, body }). */
export function tryTakeSeat(
  gameId: string,
  player: Player,
): { status: number; body: { error?: { code: string; message: string; details?: unknown } } } {
  try {
    takeSeat(gameId, player);
    return { status: 200, body: {} };
  } catch (error) {
    if (!(error instanceof AppError)) throw error;
    return {
      status: error.statusCode,
      body: { error: { code: error.code, message: error.message, details: error.details } },
    };
  }
}
