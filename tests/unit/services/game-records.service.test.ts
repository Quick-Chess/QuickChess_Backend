import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { PG_UNIQUE_VIOLATION } from '../../../src/db/errors.js';
import type { Game } from '../../../src/game/types.js';
import { logger } from '../../../src/lib/logger/index.js';
import {
  getGamesRepository,
  setGamesRepository,
  type GamesRepository,
} from '../../../src/repositories/games.repository.js';
import { saveFinishedGame, waitForGameSaves } from '../../../src/services/game-records.service.js';

function finishedGame(id = '23456789'): Game {
  return {
    gameId: id,
    white: { kind: 'account', playerId: 'w-1', name: 'White' },
    black: { kind: 'account', playerId: 'b-1', name: 'Black' },
    timeControl: { initialMs: 300_000, incrementMs: 0 },
    clock: { whiteMs: 290_000, blackMs: 280_000, turn: 'w', lastTickAt: null },
    fen: '4k3/8/8/8/8/8/8/4K3 w - - 0 1',
    moves: [],
    result: { winner: null, reason: 'stalemate' },
    rematchOf: null,
    createdAt: new Date('2026-12-01T00:00:00Z'),
    startedAt: new Date('2026-12-01T00:00:01Z'),
    endedAt: new Date('2026-12-01T00:01:00Z'),
  } as unknown as Game;
}

describe('saveFinishedGame id-clash handling', () => {
  const originalRepo = getGamesRepository();

  afterEach(() => {
    setGamesRepository(originalRepo);
    jest.restoreAllMocks();
  });

  it('retries once with a fresh id on wrapped 23505 games_pkey and logs game saved once', async () => {
    const wrapped = Object.assign(new Error('Failed query'), {
      cause: Object.assign(new Error('duplicate key'), {
        code: PG_UNIQUE_VIOLATION,
        constraint: 'games_pkey',
      }),
    });
    const insertFinishedGame = jest
      .fn<(...args: unknown[]) => Promise<void>>()
      .mockRejectedValueOnce(wrapped)
      .mockResolvedValueOnce(undefined);
    setGamesRepository({
      insertFinishedGame,
    } as unknown as GamesRepository);
    const infoSpy = jest.spyOn(logger, 'info').mockImplementation(() => logger);
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => logger);

    saveFinishedGame(finishedGame('23456789'));
    await waitForGameSaves();

    expect(insertFinishedGame).toHaveBeenCalledTimes(2);
    const retryRow = insertFinishedGame.mock.calls[1]?.[0] as { id: string };
    expect(retryRow.id).not.toBe('23456789');
  });

  it('does not retry on a non-games_pkey unique violation', async () => {
    const wrapped = Object.assign(new Error('Failed query'), {
      cause: { code: PG_UNIQUE_VIOLATION, constraint: 'other_constraint' },
    });
    const insertFinishedGame = jest
      .fn<(...args: unknown[]) => Promise<void>>()
      .mockRejectedValueOnce(wrapped);
    setGamesRepository({
      insertFinishedGame,
    } as unknown as GamesRepository);
    const errorSpy = jest.spyOn(logger, 'error').mockImplementation(() => logger);

    saveFinishedGame(finishedGame('23456789'));
    await waitForGameSaves();

    expect(insertFinishedGame).toHaveBeenCalledTimes(1);
  });
});
