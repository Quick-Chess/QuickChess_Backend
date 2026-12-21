/**
 * The games service's rarer paths (#120), next to games.service.test.ts: the live-game limit, a
 * timeout when the winner couldn't have checkmated, and a clock that ran out just before a
 * rematch request.
 */
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { env } from '../../../src/config/env.js';
import type { Player } from '../../../src/game/types.js';
import {
  clearGames,
  createGame,
  findGame,
  joinGame,
  makeMove,
  offerRematch,
} from '../../../src/services/games.service.js';

const newPlayer = (): Player => {
  const playerId = randomUUID();
  return { playerId, name: `p-${playerId.slice(0, 4)}` };
};

beforeEach(() => clearGames());
afterEach(() => {
  clearGames();
  jest.useRealTimers();
});

/** A game where both have moved: e4 e5 Nf3, Black's clock running. */
function gameInProgress() {
  const white = newPlayer();
  const black = newPlayer();
  const { gameId } = createGame(white, 'white');
  joinGame(gameId, black);
  makeMove(gameId, white.playerId, { from: 'e2', to: 'e4' });
  makeMove(gameId, black.playerId, { from: 'e7', to: 'e5' });
  makeMove(gameId, white.playerId, { from: 'g1', to: 'f3' });
  return { gameId, white, black };
}

describe('the live-game limit', () => {
  it('refuses a new game once MAX_LIVE_GAMES are in memory (503 TOO_MANY_LIVE_GAMES)', () => {
    for (let i = 0; i < env.MAX_LIVE_GAMES; i++) createGame(newPlayer(), 'white');
    expect(() => createGame(newPlayer(), 'black')).toThrow(
      expect.objectContaining({ statusCode: 503, code: 'TOO_MANY_LIVE_GAMES' }),
    );
  });
});

describe('running out of time', () => {
  it('when the winner has nothing left to checkmate with, it is a draw', () => {
    jest.useFakeTimers();
    const { gameId } = gameInProgress();
    // White is down to a bare king: Black's time running out can't make White the winner.
    const game = findGame(gameId)!;
    game.fen = 'k7/p7/8/8/8/8/8/7K b - - 0 3';

    jest.advanceTimersByTime(11 * 60_000);

    // (The finished game has also left memory after its rematch window: the object remains.)
    expect(game).toMatchObject({
      status: 'finished',
      result: { winner: null, reason: 'timeout' },
    });
  });

  it('a rematch request just after the clock ran out (before the timer fired) still works', () => {
    jest.useFakeTimers();
    const { gameId, white } = gameInProgress();
    // The time passes without the game's own timer having run yet.
    jest.setSystemTime(Date.now() + 11 * 60_000);

    const game = offerRematch(gameId, white.playerId);
    expect(game).toMatchObject({
      status: 'finished',
      result: { winner: 'white', reason: 'timeout' },
    });
    expect(game.rematch.offeredBy).toBe('white');
  });
});
