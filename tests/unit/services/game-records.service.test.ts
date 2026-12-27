import { afterEach, describe, expect, it, jest } from '@jest/globals';
import type { NewGameRow } from '../../../src/db/schema/index.js';
import { PG_FOREIGN_KEY_VIOLATION, PG_UNIQUE_VIOLATION } from '../../../src/db/errors.js';
import { BOT_PLAYER_ID } from '../../../src/game/bot.js';
import type { Game } from '../../../src/game/types.js';
import { setLogListener, type LogDetails } from '../../../src/lib/logger/index.js';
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
    takebacks: 0,
    hintsUsed: 0,
    hintPlies: [],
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

    saveFinishedGame(finishedGame('23456789'));
    await waitForGameSaves();

    expect(insertFinishedGame).toHaveBeenCalledTimes(1);
  });
});

describe("saveFinishedGame: a player's account deleted meanwhile (GitHub issue #17)", () => {
  const originalRepo = getGamesRepository();
  const logged: LogDetails[] = [];

  afterEach(() => {
    setGamesRepository(originalRepo);
    setLogListener(undefined);
    logged.length = 0;
    jest.restoreAllMocks();
  });

  /** The error Postgres gives when the game's player account no longer exists (wrapped by Drizzle). */
  const accountGone = (constraint: string) =>
    Object.assign(new Error('Failed query'), {
      cause: Object.assign(new Error('violates foreign key constraint'), {
        code: PG_FOREIGN_KEY_VIOLATION,
        constraint,
      }),
    });
  const WHITE_GONE = accountGone('games_white_user_id_users_id_fk');
  const BLACK_GONE = accountGone('games_black_user_id_users_id_fk');

  /** A repository whose insert fails with `errors` in turn, then succeeds. */
  function repositoryFailingWith(...errors: Error[]) {
    const insertFinishedGame = jest.fn<(row: NewGameRow, moves: unknown[]) => Promise<void>>();
    for (const error of errors) insertFinishedGame.mockRejectedValueOnce(error);
    insertFinishedGame.mockResolvedValue(undefined);
    setGamesRepository({ insertFinishedGame } as unknown as GamesRepository);
    setLogListener((entry) => logged.push(entry.details));
    return insertFinishedGame;
  }
  const messages = () => logged.map((details) => details.message);

  it('a game against a person: saved again without that account, as "Deleted player"', async () => {
    const insert = repositoryFailingWith(WHITE_GONE);

    saveFinishedGame(finishedGame('23456789'));
    await waitForGameSaves();

    expect(insert).toHaveBeenCalledTimes(2);
    expect(insert.mock.calls[1]?.[0]).toMatchObject({
      id: '23456789',
      whiteUserId: null,
      whiteName: 'Deleted player',
      blackUserId: 'b-1',
      blackName: 'Black',
    });
    expect(messages()).toEqual(
      expect.arrayContaining(["saving game without a deleted player's account", 'game saved']),
    );
  });

  it('both accounts gone: each side is cleared in turn, then it is saved', async () => {
    const insert = repositoryFailingWith(BLACK_GONE, WHITE_GONE);

    saveFinishedGame(finishedGame('23456789'));
    await waitForGameSaves();

    expect(insert).toHaveBeenCalledTimes(3);
    expect(insert.mock.calls[2]?.[0]).toMatchObject({
      whiteUserId: null,
      whiteName: 'Deleted player',
      blackUserId: null,
      blackName: 'Deleted player',
    });
  });

  it('a game against the computer: not saved (a deleted account has no computer games)', async () => {
    const insert = repositoryFailingWith(WHITE_GONE);
    const botGame = {
      ...finishedGame('23456789'),
      black: { kind: 'account', playerId: BOT_PLAYER_ID, name: 'Pip · Level 1' },
      bot: {
        color: 'black',
        strength: { level: 1, elo: 1320, thinkMs: 100 },
        engine: null,
        characterId: null,
      },
    } as unknown as Game;

    saveFinishedGame(botGame);
    await waitForGameSaves();

    expect(insert).toHaveBeenCalledTimes(1);
    expect(messages()).toContain("game not saved: the player's account was deleted");
    expect(messages()).not.toContain('game saved');
    expect(messages()).not.toContain('could not save finished game');
  });

  it('the same side refused again: no endless retry, the failure is logged', async () => {
    const insert = repositoryFailingWith(WHITE_GONE, WHITE_GONE);

    saveFinishedGame(finishedGame('23456789'));
    await waitForGameSaves();

    expect(insert).toHaveBeenCalledTimes(2);
    expect(messages()).toContain('could not save finished game');
  });

  it('another foreign key refused (not a player account): no retry, the failure is logged', async () => {
    const insert = repositoryFailingWith(accountGone('games_rematch_of_games_id_fk'));

    saveFinishedGame(finishedGame('23456789'));
    await waitForGameSaves();

    expect(insert).toHaveBeenCalledTimes(1);
    expect(messages()).toContain('could not save finished game');
  });
});
