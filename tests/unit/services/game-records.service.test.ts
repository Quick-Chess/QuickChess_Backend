/**
 * Saved games (game-records.service): what is saved when a game finishes, and the reading side
 * (past games by page and filter, one game for the replay, the win/loss record).
 *
 * Tests use the in-memory repositories (tests/support/memory-repositories.ts), so saved games
 * go to a list: the rules are tested here; the SQL itself needs a real (test) database.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { randomUUID } from 'node:crypto';
import type { Player } from '../../../src/game/types.js';
import { clearSavedGames, savedGames } from '../../support/memory-repositories.js';
import {
  PAST_GAMES_PAGE_SIZE,
  getPastGame,
  listPastGames,
  getPlayerStats,
} from '../../../src/services/game-records.service.js';
import {
  acceptDraw,
  acceptRematch,
  clearGames,
  createGame,
  joinGame,
  makeMove,
  offerDraw,
  offerRematch,
  resign,
} from '../../../src/services/games.service.js';
import { clearGuests, createGuest } from '../../../src/services/guests.service.js';
import { guestPlayer } from '../../../src/services/players.service.js';

const account = (name: string): Player => ({ playerId: randomUUID(), name, kind: 'user' });
const guest = (): Player => guestPlayer(createGuest());

beforeEach(() => {
  jest.useFakeTimers(); // each finished game ends 1 s after the previous one (a clear order)
  clearGames();
  clearGuests();
  clearSavedGames();
});
afterEach(() => {
  clearGames();
  jest.useRealTimers();
});

type Ending = 'white wins' | 'black wins' | 'draw';

/**
 * Play a game to the end: `moves` ("e2e4", alternating from White), then the ending
 * (a resignation, or a draw agreed after the moves). Returns the game id.
 */
function finishedGame(white: Player, black: Player, ending: Ending, moves = ['e2e4']): string {
  const { gameId } = createGame(white, 'white');
  joinGame(gameId, black);
  moves.forEach((m, i) => {
    const mover = i % 2 === 0 ? white : black;
    makeMove(gameId, mover.playerId, { from: m.slice(0, 2), to: m.slice(2, 4) });
  });
  if (ending === 'white wins') resign(gameId, black.playerId);
  if (ending === 'black wins') resign(gameId, white.playerId);
  if (ending === 'draw') {
    offerDraw(gameId, white.playerId);
    acceptDraw(gameId, black.playerId);
  }
  jest.advanceTimersByTime(1_000);
  return gameId;
}

/** The one game saved so far (fails the test if there are 0 or several). */
function onlySavedGame() {
  const saved = savedGames();
  expect(saved).toHaveLength(1);
  return saved[0]!;
}

describe('saving a finished game', () => {
  it('account vs account → the game row and every move, with the clock after it', () => {
    const alice = account('alice');
    const bob = account('bob');

    const gameId = finishedGame(alice, bob, 'black wins', ['e2e4', 'e7e5']);

    const { game, moves } = onlySavedGame();
    expect(game).toMatchObject({
      id: gameId,
      whiteUserId: alice.playerId,
      whiteName: 'alice',
      whiteKind: 'user',
      blackUserId: bob.playerId,
      blackName: 'bob',
      blackKind: 'user',
      winner: 'black',
      endReason: 'resignation',
      initialMs: 600_000,
      incrementMs: 0,
      moveCount: 2,
      rematchOf: null,
      endedAt: expect.any(Date),
    });
    expect(moves).toEqual([
      expect.objectContaining({ gameId, ply: 1, color: 'white', san: 'e4', promotion: null }),
      expect.objectContaining({ gameId, ply: 2, color: 'black', san: 'e5', promotion: null }),
    ]);
    expect(moves[0]?.clockMsLeft).toEqual(expect.any(Number));
  });

  it('account vs guest → the game row only (no moves), the guest has no user id', () => {
    const alice = account('alice');
    const visitor = guest();

    finishedGame(visitor, alice, 'draw', ['e2e4', 'e7e5']);

    const { game, moves } = onlySavedGame();
    expect(game).toMatchObject({
      whiteUserId: null,
      whiteName: visitor.name,
      whiteKind: 'guest',
      blackUserId: alice.playerId,
      winner: null,
      endReason: 'draw_agreed',
      moveCount: 2,
    });
    expect(moves).toEqual([]);
  });

  it('guest vs guest → nothing is saved', () => {
    finishedGame(guest(), guest(), 'white wins');

    expect(savedGames()).toEqual([]);
  });

  it('a rematch is saved with a link to the game before it', () => {
    const alice = account('alice');
    const bob = account('bob');
    const first = finishedGame(alice, bob, 'white wins');
    offerRematch(first, alice.playerId);
    const second = acceptRematch(first, bob.playerId).rematch.nextGameId!;

    resign(second, alice.playerId); // alice is Black in the rematch

    expect(savedGames().map(({ game }) => [game.id, game.rematchOf])).toEqual([
      [first, null],
      [second, first],
    ]);
  });
});

describe('listPastGames', () => {
  it("the account's games, newest first, from its side", async () => {
    const alice = account('alice');
    const bob = account('bob');
    const visitor = guest();
    const won = finishedGame(alice, bob, 'white wins');
    const drawn = finishedGame(bob, alice, 'draw');
    const lost = finishedGame(visitor, alice, 'white wins', ['e2e4', 'e7e5']);
    finishedGame(bob, account('carol'), 'white wins'); // not alice's

    const page = await listPastGames(alice, { result: 'all', page: 1 });

    expect(page).toMatchObject({
      page: 1,
      pageSize: PAST_GAMES_PAGE_SIZE,
      total: 3,
      totalPages: 1,
    });
    expect(page.games.map((g) => g.gameId)).toEqual([lost, drawn, won]);
    expect(page.games).toEqual([
      {
        gameId: lost,
        yourColor: 'black',
        opponent: { name: visitor.name, kind: 'guest' },
        result: { winner: 'white', reason: 'resignation' },
        outcome: 'loss',
        movesPlayed: 2,
        hasMoves: false, // moves are not saved against a guest
        endedAt: expect.any(Date),
      },
      expect.objectContaining({
        gameId: drawn,
        yourColor: 'black',
        opponent: { name: 'bob', kind: 'user' },
        outcome: 'draw',
        hasMoves: true,
      }),
      expect.objectContaining({ gameId: won, yourColor: 'white', outcome: 'win', hasMoves: true }),
    ]);
  });

  it.each([
    ['win', ['won']],
    ['loss', ['lost']],
    ['draw', ['drawn']],
  ] as const)('result=%s → only those games', async (result, expected) => {
    const alice = account('alice');
    const bob = account('bob');
    const ids = {
      won: finishedGame(bob, alice, 'black wins'), // alice is Black and wins
      lost: finishedGame(alice, bob, 'black wins'),
      drawn: finishedGame(alice, bob, 'draw'),
    };

    const page = await listPastGames(alice, { result, page: 1 });

    expect(page.games.map((g) => g.gameId)).toEqual(expected.map((name) => ids[name]));
    expect(page.total).toBe(1);
  });

  it(`${PAST_GAMES_PAGE_SIZE} per page; a page past the end is empty`, async () => {
    const alice = account('alice');
    const bob = account('bob');
    const ids: string[] = [];
    for (let i = 0; i <= PAST_GAMES_PAGE_SIZE; i++)
      ids.push(finishedGame(alice, bob, 'white wins'));
    const newestFirst = [...ids].reverse();

    const first = await listPastGames(alice, { result: 'all', page: 1 });
    const second = await listPastGames(alice, { result: 'all', page: 2 });
    const third = await listPastGames(alice, { result: 'all', page: 3 });

    expect(first.games.map((g) => g.gameId)).toEqual(newestFirst.slice(0, PAST_GAMES_PAGE_SIZE));
    expect(second.games.map((g) => g.gameId)).toEqual([ids[0]]);
    expect(third.games).toEqual([]);
    for (const page of [first, second, third]) {
      expect(page).toMatchObject({ total: PAST_GAMES_PAGE_SIZE + 1, totalPages: 2 });
    }
  });

  it('no games yet → an empty first page', async () => {
    expect(await listPastGames(account('alice'), { result: 'all', page: 1 })).toEqual({
      games: [],
      page: 1,
      pageSize: PAST_GAMES_PAGE_SIZE,
      total: 0,
      totalPages: 0,
    });
  });

  it('a guest → 403 ACCOUNT_REQUIRED', async () => {
    await expect(listPastGames(guest(), { result: 'all', page: 1 })).rejects.toMatchObject({
      statusCode: 403,
      code: 'ACCOUNT_REQUIRED',
    });
  });
});

describe('getPastGame', () => {
  it('the game with its moves in order, from the account side', async () => {
    const alice = account('alice');
    const bob = account('bob');
    const gameId = finishedGame(alice, bob, 'black wins', ['e2e4', 'e7e5', 'g1f3']);

    const game = await getPastGame(bob, gameId);

    expect(game).toMatchObject({
      gameId,
      white: { name: 'alice', kind: 'user' },
      black: { name: 'bob', kind: 'user' },
      yourColor: 'black',
      result: { winner: 'black', reason: 'resignation' },
      outcome: 'win',
      timeControl: { initialMs: 600_000, incrementMs: 0 },
      finalClock: { whiteMs: expect.any(Number), blackMs: expect.any(Number) },
      movesPlayed: 3,
      rematchOf: null,
    });
    expect(game.moves.map((m) => m.san)).toEqual(['e4', 'e5', 'Nf3']);
    expect(game.moves[0]).toEqual({
      color: 'white',
      from: 'e2',
      to: 'e4',
      san: 'e4',
      clockMsLeft: expect.any(Number),
    }); // no `promotion` key when there was none
  });

  it('against a guest → the game without moves', async () => {
    const alice = account('alice');
    const gameId = finishedGame(alice, guest(), 'white wins', ['e2e4', 'e7e5']);

    const game = await getPastGame(alice, gameId);

    expect(game).toMatchObject({ movesPlayed: 2, moves: [] });
  });

  it("someone else's game and a missing game look the same: 404 GAME_NOT_FOUND", async () => {
    const gameId = finishedGame(account('alice'), account('bob'), 'draw');
    const notFound = { statusCode: 404, code: 'GAME_NOT_FOUND' };

    await expect(getPastGame(account('carol'), gameId)).rejects.toMatchObject(notFound);
    await expect(getPastGame(account('carol'), 'ABCDEFGH')).rejects.toMatchObject(notFound);
  });

  it('a guest → 403 ACCOUNT_REQUIRED (even for a game they played)', async () => {
    const visitor = guest();
    const gameId = finishedGame(account('alice'), visitor, 'draw');

    await expect(getPastGame(visitor, gameId)).rejects.toMatchObject({
      code: 'ACCOUNT_REQUIRED',
    });
  });
});

describe('getPlayerStats', () => {
  it('counts wins, losses and draws from the account side (either color)', async () => {
    const alice = account('alice');
    const bob = account('bob');
    finishedGame(alice, bob, 'white wins'); // alice wins as White
    finishedGame(bob, alice, 'white wins'); // alice loses as Black
    finishedGame(bob, alice, 'black wins'); // alice wins as Black
    finishedGame(alice, guest(), 'draw');
    finishedGame(bob, account('carol'), 'white wins'); // not alice's

    expect(await getPlayerStats(alice)).toEqual({ played: 4, wins: 2, losses: 1, draws: 1 });
    expect(await getPlayerStats(account('dave'))).toEqual({
      played: 0,
      wins: 0,
      losses: 0,
      draws: 0,
    });
  });

  it('a guest → 403 ACCOUNT_REQUIRED', async () => {
    await expect(getPlayerStats(guest())).rejects.toMatchObject({ code: 'ACCOUNT_REQUIRED' });
  });
});
