/**
 * The games repository against a real Postgres (PGlite, #119): saving a game with its moves in
 * one transaction, rematch links, the past-games list (filters, order, pages), one game, stats.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { postgresGamesRepository as games } from '../../src/repositories/games.repository.js';
import { createAccount, finishedGame, moveRows } from '../support/db-rows.js';
import { useTestDatabase, type TestDatabase } from '../support/test-database.js';

let database: TestDatabase;
let alice: { id: string; name: string };
let bob: { id: string; name: string };

beforeAll(async () => {
  database = await useTestDatabase();
}, 60_000);
beforeEach(async () => {
  await database.empty();
  alice = { id: (await createAccount('alice')).id, name: 'alice' };
  bob = { id: (await createAccount('bob')).id, name: 'bob' };
});
afterAll(async () => {
  await database.close();
});

const at = (minutes: number) => new Date(Date.UTC(2026, 11, 20, 12, minutes));

describe('saving a finished game', () => {
  it('saves the game and its moves', async () => {
    const game = finishedGame(alice, bob);
    await games.insertFinishedGame(game, moveRows(game.id, 3));
    const saved = await games.findSavedGameOf(alice.id, game.id);
    expect(saved?.game).toMatchObject({ id: game.id, winner: 'white', endReason: 'checkmate' });
    expect(saved?.moves.map((m) => m.san)).toEqual(['m1', 'm2', 'm3']);
  });

  it('a game with no moves is saved too', async () => {
    const game = finishedGame(alice, bob, { endReason: 'no_first_move', moveCount: 0 });
    await games.insertFinishedGame(game, []);
    expect((await games.findSavedGameOf(bob.id, game.id))?.moves).toEqual([]);
  });

  it('all or nothing: a bad move row saves neither the game nor any move', async () => {
    const game = finishedGame(alice, bob);
    const bad = [...moveRows(game.id, 2), { ...moveRows(game.id, 1)[0]! }]; // ply 1 twice
    await expect(games.insertFinishedGame(game, bad)).rejects.toThrow();
    expect(await database.query('select id from games')).toEqual([]);
    expect(await database.query('select * from moves')).toEqual([]);
  });

  it('keeps the link to the game it was a rematch of', async () => {
    const first = finishedGame(alice, bob);
    await games.insertFinishedGame(first, []);
    const rematch = finishedGame(bob, alice, { rematchOf: first.id });
    await games.insertFinishedGame(rematch, []);
    expect((await games.findSavedGameOf(alice.id, rematch.id))?.game.rematchOf).toBe(first.id);
  });

  it('a rematch of a game that was never saved is saved without the link', async () => {
    const rematch = finishedGame(alice, bob, { rematchOf: 'unsaved1' });
    await games.insertFinishedGame(rematch, moveRows(rematch.id, 2));
    const saved = await games.findSavedGameOf(alice.id, rematch.id);
    expect(saved?.game.rematchOf).toBeNull();
    expect(saved?.moves).toHaveLength(2);
  });

  it('other errors are passed on (a game saved twice)', async () => {
    const game = finishedGame(alice, bob);
    await games.insertFinishedGame(game, []);
    await expect(games.insertFinishedGame(game, [])).rejects.toThrow();
  });

  it('a game whose player account is unknown is refused (no rematch link to drop)', async () => {
    const game = finishedGame({ id: '00000000-0000-0000-0000-000000000000', name: 'ghost' }, bob);
    await expect(games.insertFinishedGame(game, [])).rejects.toThrow();
  });
});

describe('the past-games list', () => {
  beforeEach(async () => {
    // alice: won as white (12:01), lost as black (12:02), drew (12:03); bob vs carol not hers.
    await games.insertFinishedGame(
      finishedGame(alice, bob, { id: 'won00001', endedAt: at(1) }),
      [],
    );
    await games.insertFinishedGame(
      finishedGame(bob, alice, { id: 'lost0001', endedAt: at(2) }),
      [],
    );
    await games.insertFinishedGame(
      finishedGame(alice, bob, {
        id: 'draw0001',
        winner: null,
        endReason: 'draw_agreed',
        endedAt: at(3),
      }),
      [],
    );
    const carol = { id: (await createAccount('carol')).id, name: 'carol' };
    await games.insertFinishedGame(
      finishedGame(bob, carol, { id: 'other001', endedAt: at(4) }),
      [],
    );
  });

  const ids = (rows: { id: string }[]) => rows.map((r) => r.id);

  it('all of the account’s games, newest first, with the total', async () => {
    const page = await games.listSavedGamesOf(alice.id, {
      result: 'all',
      opponent: 'all',
      limit: 10,
      offset: 0,
    });
    expect(ids(page.rows)).toEqual(['draw0001', 'lost0001', 'won00001']);
    expect(page.total).toBe(3);
  });

  it.each([
    ['win', ['won00001']],
    ['loss', ['lost0001']],
    ['draw', ['draw0001']],
  ] as const)('filter %s', async (result, expected) => {
    const page = await games.listSavedGamesOf(alice.id, {
      result,
      opponent: 'all',
      limit: 10,
      offset: 0,
    });
    expect(ids(page.rows)).toEqual(expected);
    expect(page.total).toBe(1);
  });

  it('pages: limit and offset, the total stays the full count', async () => {
    const first = await games.listSavedGamesOf(alice.id, {
      result: 'all',
      opponent: 'all',
      limit: 2,
      offset: 0,
    });
    const second = await games.listSavedGamesOf(alice.id, {
      result: 'all',
      opponent: 'all',
      limit: 2,
      offset: 2,
    });
    expect(ids(first.rows)).toEqual(['draw0001', 'lost0001']);
    expect(ids(second.rows)).toEqual(['won00001']);
    expect([first.total, second.total]).toEqual([3, 3]);
  });

  it('games that ended at the same moment keep a fixed order', async () => {
    const dana = { id: (await createAccount('dana')).id, name: 'dana' };
    for (const id of ['same0001', 'same0002', 'same0003']) {
      await games.insertFinishedGame(finishedGame(dana, bob, { id, endedAt: at(30) }), []);
    }
    const page = await games.listSavedGamesOf(dana.id, {
      result: 'all',
      opponent: 'all',
      limit: 10,
      offset: 0,
    });
    expect(ids(page.rows)).toEqual(['same0003', 'same0002', 'same0001']);
  });

  it('an account with no games: empty, total 0', async () => {
    const erin = await createAccount('erin');
    expect(
      await games.listSavedGamesOf(erin.id, {
        result: 'all',
        opponent: 'all',
        limit: 10,
        offset: 0,
      }),
    ).toEqual({
      rows: [],
      total: 0,
    });
  });
});

describe('one saved game and the stats', () => {
  it('another player’s game looks the same as a missing one', async () => {
    const carol = { id: (await createAccount('carol')).id, name: 'carol' };
    const game = finishedGame(bob, carol);
    await games.insertFinishedGame(game, moveRows(game.id, 2));
    expect(await games.findSavedGameOf(alice.id, game.id)).toBeUndefined();
    expect(await games.findSavedGameOf(alice.id, 'missing1')).toBeUndefined();
  });

  it('moves come back in order even if saved out of order', async () => {
    const game = finishedGame(alice, bob);
    await games.insertFinishedGame(game, moveRows(game.id, 4).reverse());
    const saved = await games.findSavedGameOf(alice.id, game.id);
    expect(saved?.moves.map((m) => m.ply)).toEqual([1, 2, 3, 4]);
  });

  it('wins, losses and draws, from the account’s side', async () => {
    await games.insertFinishedGame(finishedGame(alice, bob), []); // alice wins (white)
    await games.insertFinishedGame(finishedGame(alice, bob, { winner: 'black' }), []); // loses
    await games.insertFinishedGame(finishedGame(bob, alice, { winner: 'black' }), []); // wins (black)
    await games.insertFinishedGame(finishedGame(bob, alice, { winner: null }), []); // draw
    expect(await games.getStatsOf(alice.id, 'human')).toEqual({
      played: 4,
      wins: 2,
      losses: 1,
      draws: 1,
    });
    expect(await games.getStatsOf(bob.id, 'human')).toEqual({
      played: 4,
      wins: 1,
      losses: 2,
      draws: 1,
    });
  });

  it('no games: all zeros', async () => {
    expect(await games.getStatsOf(alice.id, 'human')).toEqual({
      played: 0,
      wins: 0,
      losses: 0,
      draws: 0,
    });
  });

  it('a deleted account’s games stay for the opponent, unlinked', async () => {
    const game = finishedGame(alice, bob);
    await games.insertFinishedGame(game, []);
    await database.query('delete from users where id = $1', [alice.id]);
    const saved = await games.findSavedGameOf(bob.id, game.id);
    expect(saved?.game).toMatchObject({ whiteUserId: null, whiteName: 'alice' });
  });
});

describe('bot games (GitHub issue #60)', () => {
  const BOT = { id: null, name: 'Stockfish · Level 5' };
  const botColumns = {
    botColor: 'black',
    botLevel: 5,
    botElo: 1650,
    botMovetimeMs: 400,
    engineVersion: 'Stockfish 17',
  } as const;

  it('saves and reads a bot game: the bot side has no account, the bot details come back', async () => {
    const game = finishedGame(alice, BOT, {
      ...botColumns,
      takebackCount: 2,
      hintsUsed: 1,
      hintPlies: [7],
      assisted: true,
      endReason: 'aborted',
      winner: null,
    });
    await games.insertFinishedGame(game, moveRows(game.id, 2));
    const saved = await games.findSavedGameOf(alice.id, game.id);
    expect(saved?.game).toMatchObject({
      ...botColumns,
      blackUserId: null,
      blackName: 'Stockfish · Level 5',
      botCharacterId: null,
      takebackCount: 2,
      hintsUsed: 1,
      hintPlies: [7],
      assisted: true,
      endReason: 'aborted',
    });
    expect(
      (
        await games.listSavedGamesOf(alice.id, {
          result: 'all',
          opponent: 'all',
          limit: 5,
          offset: 0,
        })
      ).total,
    ).toBe(1);
  });

  it('a game between two people gets the defaults: no bot, no takebacks, no hints', async () => {
    const game = finishedGame(alice, bob);
    await games.insertFinishedGame(game, []);
    expect((await games.findSavedGameOf(alice.id, game.id))?.game).toMatchObject({
      botColor: null,
      botLevel: null,
      botElo: null,
      botMovetimeMs: null,
      engineVersion: null,
      botCharacterId: null,
      takebackCount: 0,
      hintsUsed: 0,
      hintPlies: [],
      assisted: false,
    });
  });

  it('refuses bot details on a game without a bot side (games_bot_columns_check)', async () => {
    const game = finishedGame(alice, bob, { botLevel: 3 });
    await expect(games.insertFinishedGame(game, [])).rejects.toThrow();
    expect(await database.query('select id from games')).toEqual([]);
  });

  it('refuses an account in the bot’s seat (games_bot_seat_check)', async () => {
    const game = finishedGame(alice, bob, botColumns); // the bot is Black, but bob is there
    await expect(games.insertFinishedGame(game, [])).rejects.toThrow();
    expect(await database.query('select id from games')).toEqual([]);
  });
});

describe('people and the computer: filters and stats (GitHub issue #62)', () => {
  const botAs = (color: 'white' | 'black') => ({
    seat: { id: null, name: 'Stockfish · Level 3' },
    columns: {
      botColor: color,
      botLevel: 3,
      botElo: 1000,
      botMovetimeMs: 150,
      engineVersion: 'Stockfish 17',
    } as const,
  });

  beforeEach(async () => {
    const black = botAs('black');
    const white = botAs('white');
    const save = (row: Parameters<typeof games.insertFinishedGame>[0]) =>
      games.insertFinishedGame(row, []);
    // Against bob: a win, a loss, a draw.
    await save(finishedGame(alice, bob, { id: 'hwin0001', endedAt: at(1) }));
    await save(finishedGame(bob, alice, { id: 'hlos0001', endedAt: at(2) }));
    await save(
      finishedGame(alice, bob, {
        id: 'hdrw0001',
        winner: null,
        endReason: 'draw_agreed',
        endedAt: at(3),
      }),
    );
    // Against the computer: a win, a loss (alice Black), a draw, an aborted game, an assisted win.
    await save(
      finishedGame(alice, black.seat, { ...black.columns, id: 'bwin0001', endedAt: at(4) }),
    );
    await save(
      finishedGame(white.seat, alice, { ...white.columns, id: 'blos0001', endedAt: at(5) }),
    );
    await save(
      finishedGame(alice, black.seat, {
        ...black.columns,
        id: 'bdrw0001',
        winner: null,
        endReason: 'stalemate',
        endedAt: at(6),
      }),
    );
    await save(
      finishedGame(alice, black.seat, {
        ...black.columns,
        id: 'babt0001',
        winner: null,
        endReason: 'aborted',
        moveCount: 0,
        endedAt: at(7),
      }),
    );
    await save(
      finishedGame(alice, black.seat, {
        ...black.columns,
        id: 'bast0001',
        takebackCount: 1,
        assisted: true,
        endedAt: at(8),
      }),
    );
  });

  const ids = async (result: 'all' | 'win' | 'loss' | 'draw', opponent: 'all' | 'human' | 'bot') =>
    (await games.listSavedGamesOf(alice.id, { result, opponent, limit: 20, offset: 0 })).rows.map(
      (row) => row.id,
    );

  it('lists by opponent, newest first; aborted and assisted games are listed', async () => {
    expect(await ids('all', 'human')).toEqual(['hdrw0001', 'hlos0001', 'hwin0001']);
    expect(await ids('all', 'bot')).toEqual([
      'bast0001',
      'babt0001',
      'bdrw0001',
      'blos0001',
      'bwin0001',
    ]);
    expect(await ids('all', 'all')).toHaveLength(8);
    const page = await games.listSavedGamesOf(alice.id, {
      result: 'all',
      opponent: 'bot',
      limit: 2,
      offset: 0,
    });
    expect(page.total).toBe(5);
  });

  it('result and opponent together; an aborted game is not a draw', async () => {
    expect(await ids('draw', 'all')).toEqual(['bdrw0001', 'hdrw0001']);
    expect(await ids('win', 'bot')).toEqual(['bast0001', 'bwin0001']);
    expect(await ids('loss', 'bot')).toEqual(['blos0001']);
    expect(await ids('loss', 'human')).toEqual(['hlos0001']);
  });

  it('stats against people and against the computer, never mixed; aborted and assisted left out', async () => {
    expect(await games.getStatsOf(alice.id, 'human')).toEqual({
      played: 3,
      wins: 1,
      losses: 1,
      draws: 1,
    });
    expect(await games.getStatsOf(alice.id, 'bot')).toEqual({
      played: 3,
      wins: 1,
      losses: 1,
      draws: 1,
    });
    expect(await games.getStatsOf(bob.id, 'bot')).toEqual({
      played: 0,
      wins: 0,
      losses: 0,
      draws: 0,
    });
  });
});
