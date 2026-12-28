/**
 * The game manager's rarer paths (#120), next to game-manager.test.ts: the live-game limit, a
 * timeout when the winner couldn't have checkmated, and a clock that ran out just before a move.
 */
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { env } from '../../../src/config/env.js';
import type { Player } from '../../../src/game/types.js';
import { gameManager } from '../../../src/services/game-manager.js';
import { waitForGameSaves } from '../../../src/services/game-records.service.js';

const newPlayer = (): Player => {
  const playerId = randomUUID();
  return { playerId, name: `p-${playerId.slice(0, 4)}` };
};

beforeEach(() => gameManager.clear());
afterEach(() => {
  gameManager.clear();
  jest.useRealTimers();
});

/** A game where both have moved: e4 e5 Nf3, Black's clock running. */
function gameInProgress() {
  const white = newPlayer();
  const black = newPlayer();
  const { gameId } = gameManager.createGame(white, 'white');
  gameManager.joinAsPlayer(gameId, black);
  gameManager.makeMove(gameId, white.playerId, { from: 'e2', to: 'e4' });
  gameManager.makeMove(gameId, black.playerId, { from: 'e7', to: 'e5' });
  gameManager.makeMove(gameId, white.playerId, { from: 'g1', to: 'f3' });
  return { gameId, white, black };
}

describe('the live-game limit', () => {
  it('refuses a new game once MAX_LIVE_GAMES are in memory (503 TOO_MANY_LIVE_GAMES)', () => {
    for (let i = 0; i < env.MAX_LIVE_GAMES; i++) gameManager.createGame(newPlayer(), 'white');
    expect(() => gameManager.createGame(newPlayer(), 'black')).toThrow(
      expect.objectContaining({ statusCode: 503, code: 'TOO_MANY_LIVE_GAMES' }),
    );
  });
});

describe('running out of time', () => {
  it('when the winner has nothing left to checkmate with, it is a draw', () => {
    jest.useFakeTimers();
    const { gameId } = gameInProgress();
    // White is down to a bare king: Black's time running out can't make White the winner.
    const game = gameManager.findGame(gameId)!;
    game.fen = 'k7/p7/8/8/8/8/8/7K b - - 0 3';

    jest.advanceTimersByTime(11 * 60_000);

    // (The finished game has left memory, GitHub issue #177: the object remains.)
    expect(game).toMatchObject({
      status: 'finished',
      result: { winner: null, reason: 'timeout' },
    });
  });

  it('a move just after the clock ran out (before the timer fired) → GAME_OVER; the game ends', async () => {
    jest.useFakeTimers();
    const { gameId, black } = gameInProgress();
    const game = gameManager.findGame(gameId)!;
    // The time passes without the game's own timer having run yet.
    jest.setSystemTime(Date.now() + 11 * 60_000);

    expect(() => gameManager.makeMove(gameId, black.playerId, { from: 'b8', to: 'c6' })).toThrow(
      expect.objectContaining({ statusCode: 409, code: 'GAME_OVER' }),
    );
    expect(game).toMatchObject({
      status: 'finished',
      result: { winner: 'white', reason: 'timeout' },
    });
    // Ended by that check, it leaves memory once saved, like any finished game (#177, #221).
    await waitForGameSaves();
    expect(gameManager.findGame(gameId)).toBeUndefined();
  });
});
