/**
 * Saving finished games and reading them back (#120), on a real Postgres (PGlite): an id that is
 * already saved gets a fresh one, unfinished games are not saved, a failed save is only logged,
 * a player's account that no longer exists is saved as "Deleted player" (#17), and promotions come
 * back in the replay.
 */
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import {
  getGamesRepository,
  postgresGamesRepository,
  setGamesRepository,
} from '../../src/repositories/games.repository.js';
import {
  getPastGame,
  listPastGames,
  saveFinishedGame,
  waitForGameSaves,
} from '../../src/services/game-records.service.js';
import { resolveBotStrength } from '../../src/engine/strength.js';
import { gameManager } from '../../src/services/game-manager.js';
import { setLogListener, type LogDetails } from '../../src/lib/logger/index.js';
import { createAccount, finishedGame, moveRows } from '../support/db-rows.js';
import { useTestDatabase, type TestDatabase } from '../support/test-database.js';

let database: TestDatabase;
let memoryRepository: ReturnType<typeof getGamesRepository>;
let alice: { playerId: string; name: string };
let bob: { playerId: string; name: string };

beforeAll(async () => {
  database = await useTestDatabase();
  memoryRepository = getGamesRepository();
  setGamesRepository(postgresGamesRepository);
}, 60_000);
beforeEach(async () => {
  await database.empty();
  gameManager.clear();
  alice = { playerId: (await createAccount('alice')).id, name: 'alice' };
  bob = { playerId: (await createAccount('bob')).id, name: 'bob' };
});
afterEach(() => gameManager.clear());
afterAll(async () => {
  setGamesRepository(memoryRepository);
  await database.close();
});

describe('saving finished games', () => {
  it('a game whose id is already saved is saved under a fresh id', async () => {
    const game = gameManager.createGame(alice, 'white');
    gameManager.joinAsPlayer(game.gameId, bob);
    // An older game with the same id is already in the database.
    await postgresGamesRepository.insertFinishedGame(
      finishedGame(
        { id: alice.playerId, name: 'alice' },
        { id: bob.playerId, name: 'bob' },
        { id: game.gameId },
      ),
      [],
    );

    gameManager.resign(game.gameId, bob.playerId); // finishing saves it
    await waitForGameSaves();

    const saved = await database.query<{ id: string }>('select id from games order by id');
    expect(saved).toHaveLength(2);
    expect(saved.map((r) => r.id)).toContain(game.gameId);
  });

  it('an unfinished game is not saved', async () => {
    const game = gameManager.createGame(alice, 'white');
    saveFinishedGame(game);
    await waitForGameSaves();
    expect(await database.query('select id from games')).toEqual([]);
  });

  it('a failed save is logged, not thrown (the game itself is unaffected)', async () => {
    const game = gameManager.createGame(alice, 'white');
    gameManager.joinAsPlayer(game.gameId, bob);
    gameManager.makeMove(game.gameId, alice.playerId, { from: 'e2', to: 'e4' });
    // A value Postgres refuses (moves.clock_ms_left is a 32-bit integer): the save fails.
    game.moves[0]!.clockMsLeft = 2 ** 40;
    const logged: LogDetails[] = [];
    setLogListener((entry) => logged.push(entry.details));

    expect(() => gameManager.resign(game.gameId, bob.playerId)).not.toThrow();
    await waitForGameSaves();
    setLogListener(undefined);

    expect(await database.query('select id from games')).toEqual([]); // nothing half-saved
    expect(logged.map((details) => details.message)).toContain('could not save finished game');
  });

  it('a player\'s account gone (deleted, GitHub issue #17): saved without it, as "Deleted player"', async () => {
    // An id with no account: what a game created in the 5 minutes after a deletion carries.
    const gone = { playerId: '00000000-0000-0000-0000-000000000000', name: 'ghost' };
    const game = gameManager.createGame(gone, 'white');
    gameManager.joinAsPlayer(game.gameId, bob);

    expect(() => gameManager.resign(game.gameId, bob.playerId)).not.toThrow();
    await waitForGameSaves();

    expect(
      await database.query(
        'select white_user_id, white_name, black_user_id, black_name from games',
      ),
    ).toEqual([
      {
        white_user_id: null,
        white_name: 'Deleted player',
        black_user_id: bob.playerId,
        black_name: 'bob',
      },
    ]);
  });

  it('a game against the computer whose account is gone is not saved (GitHub issue #17)', async () => {
    const gone = { playerId: '00000000-0000-0000-0000-000000000000', name: 'ghost' };
    const strength = resolveBotStrength(
      { level: 1 },
      { eloRange: { min: 1320, max: 3190 }, maxMovetimeMs: 1_500 },
    );
    const game = gameManager.createBotGame(gone, 'white', strength, null);

    gameManager.resign(game.gameId, gone.playerId);
    await waitForGameSaves();

    expect(await database.query('select id from games')).toEqual([]);
  });
});

describe('reading them back', () => {
  it('a promotion is part of the replay; the list shows the outcome from each side', async () => {
    const row = finishedGame(
      { id: alice.playerId, name: 'alice' },
      { id: bob.playerId, name: 'bob' },
    );
    const moves = moveRows(row.id, 2).map((m, i) =>
      i === 1 ? { ...m, fromSquare: 'a2', toSquare: 'a1', promotion: 'q', san: 'a1=Q' } : m,
    );
    await postgresGamesRepository.insertFinishedGame(row, moves);

    const past = await getPastGame(alice, row.id);
    expect(past.moves[0]).not.toHaveProperty('promotion');
    expect(past.moves[1]).toMatchObject({ from: 'a2', to: 'a1', promotion: 'q', san: 'a1=Q' });

    const aliceList = await listPastGames(alice, { page: 1, result: 'all' });
    const bobList = await listPastGames(bob, { page: 1, result: 'all' });
    expect(aliceList.games[0]).toMatchObject({
      yourColor: 'white',
      outcome: 'win',
      opponent: { name: 'bob' },
    });
    expect(bobList.games[0]).toMatchObject({
      yourColor: 'black',
      outcome: 'loss',
      opponent: { name: 'alice' },
    });
  });
});

describe('bot games (GitHub issue #60)', () => {
  it('a finished bot game is saved with its bot, and the replay and list return it', async () => {
    const strength = resolveBotStrength(
      { level: 5 },
      { eloRange: { min: 1320, max: 3190 }, maxMovetimeMs: 1_500 },
    );
    const game = gameManager.createBotGame(alice, 'white', strength, 'Stockfish 17');
    gameManager.resign(game.gameId, alice.playerId);
    await waitForGameSaves();

    const [row] = await database.query(
      'select black_user_id, black_name, bot_color, bot_level, bot_elo, bot_movetime_ms, engine_version, takeback_count, assisted from games',
    );
    expect(row).toEqual({
      black_user_id: null,
      black_name: 'Stockfish · Level 5',
      bot_color: 'black',
      bot_level: 5,
      bot_elo: 1650,
      bot_movetime_ms: 400,
      engine_version: 'Stockfish 17',
      takeback_count: 0,
      assisted: false,
    });

    const bot = {
      color: 'black',
      name: 'Stockfish · Level 5',
      level: 5,
      elo: 1650,
      characterId: null,
    };
    expect(await getPastGame(alice, game.gameId)).toMatchObject({
      bot,
      takebacks: 0,
      outcome: 'loss',
      result: { winner: 'black', reason: 'resignation' },
    });
    const page = await listPastGames(alice, { result: 'loss', page: 1 });
    expect(page.games).toEqual([expect.objectContaining({ gameId: game.gameId, bot })]);
  });

  it('games saved before #60 (and human games) read with no bot', async () => {
    const game = gameManager.createGame(alice, 'white');
    gameManager.joinAsPlayer(game.gameId, bob);
    gameManager.resign(game.gameId, bob.playerId);
    await waitForGameSaves();
    expect(await getPastGame(alice, game.gameId)).toMatchObject({ bot: null, takebacks: 0 });
  });
});
