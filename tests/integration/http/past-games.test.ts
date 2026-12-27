/**
 * An account's finished games over HTTP: GET /me/past-games (by page, filter by result),
 * GET /me/past-games/:id (one game for the replay), GET /me/stats.
 *
 * Accounts are created directly (no bcrypt, these tests are not about passwords) and games
 * are played through the games service; saved games are kept in memory (tests/support/).
 */
import { beforeEach, describe, expect, it } from '@jest/globals';
import { request } from '../../support/request.js';
import { createApp } from '../../../src/app.js';
import type { Player } from '../../../src/game/types.js';
import { clearSavedGames, clearUsers } from '../../support/memory-repositories.js';
import { createTestPlayer } from '../../support/players.js';
import { gameManager } from '../../../src/services/game-manager.js';

const app = createApp();

beforeEach(() => {
  gameManager.clear();
  clearUsers();
  clearSavedGames();
});

/** An account: `player` for the games service, `cookie` for HTTP requests. */
async function newAccount(username: string): Promise<{ player: Player; cookie: string }> {
  const { playerId, name, cookie } = await createTestPlayer(username);
  return { player: { playerId, name }, cookie };
}

/** White plays e4, then `loser` resigns. Returns the game id. */
function finishedGame(white: Player, black: Player, loser: Player): string {
  const { gameId } = gameManager.createGame(white, 'white');
  gameManager.joinAsPlayer(gameId, black);
  gameManager.makeMove(gameId, white.playerId, { from: 'e2', to: 'e4' });
  gameManager.resign(gameId, loser.playerId);
  return gameId;
}

const get = (path: string, cookie?: string) => {
  const req = request(app).get(path);
  return cookie ? req.set('Cookie', cookie) : req;
};

describe('GET /me/past-games', () => {
  it('lists the account games with paging info; result= filters them', async () => {
    const alice = await newAccount('alice');
    const bob = await newAccount('bob');
    const won = finishedGame(alice.player, bob.player, bob.player);
    const lost = finishedGame(alice.player, bob.player, alice.player);

    const all = await get('/me/past-games', alice.cookie);
    const wins = await get('/me/past-games?result=win', alice.cookie);

    expect(all.status).toBe(200);
    expect(all.body).toMatchObject({ page: 1, pageSize: 20, total: 2, totalPages: 1 });
    expect(all.body.games.map((g: { gameId: string }) => g.gameId).sort()).toEqual(
      [won, lost].sort(),
    );
    expect(wins.body).toMatchObject({
      total: 1,
      games: [
        {
          gameId: won,
          yourColor: 'white',
          opponent: { name: 'bob' },
          result: { winner: 'white', reason: 'resignation' },
          outcome: 'win',
          movesPlayed: 1,
          endedAt: expect.any(String),
        },
      ],
    });
  });

  it('page= picks the page; past the end → an empty list, not an error', async () => {
    const alice = await newAccount('alice');

    const res = await get('/me/past-games?page=3', alice.cookie);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ games: [], page: 3, pageSize: 20, total: 0, totalPages: 0 });
  });

  it.each([
    ['result=wins', 'result'],
    ['page=0', 'page'],
    ['page=abc', 'page'],
    ['page=1.5', 'page'],
  ])('?%s → 400 VALIDATION_ERROR on %s', async (query, field) => {
    const alice = await newAccount('alice');

    const res = await get(`/me/past-games?${query}`, alice.cookie);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.details).toEqual([expect.objectContaining({ path: field })]);
  });

  it('no login → 401', async () => {
    const nobody = await get('/me/past-games');

    expect(nobody.status).toBe(401);
  });
});

describe('GET /me/past-games/:id', () => {
  it('one of your games → the game with its moves', async () => {
    const alice = await newAccount('alice');
    const bob = await newAccount('bob');
    const gameId = finishedGame(alice.player, bob.player, bob.player);

    const res = await get(`/me/past-games/${gameId}`, bob.cookie);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      gameId,
      white: { name: 'alice' },
      black: { name: 'bob' },
      yourColor: 'black',
      outcome: 'loss',
      movesPlayed: 1,
      moves: [{ color: 'white', from: 'e2', to: 'e4', san: 'e4' }],
    });
  });

  it("someone else's game and an unknown id → the same 404 GAME_NOT_FOUND", async () => {
    const alice = await newAccount('alice');
    const bob = await newAccount('bob');
    const carol = await newAccount('carol');
    const gameId = finishedGame(alice.player, bob.player, bob.player);

    const others = await get(`/me/past-games/${gameId}`, carol.cookie);
    const unknown = await get('/me/past-games/ABCDEFGH', carol.cookie);

    for (const res of [others, unknown]) {
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('GAME_NOT_FOUND');
    }
  });

  it('a malformed id → 400', async () => {
    const alice = await newAccount('alice');

    const malformed = await get('/me/past-games/bad-id', alice.cookie);

    expect(malformed.status).toBe(400);
  });
});

describe('GET /me/stats', () => {
  it('wins, losses and draws of the account', async () => {
    const alice = await newAccount('alice');
    const bob = await newAccount('bob');
    finishedGame(alice.player, bob.player, bob.player);
    finishedGame(bob.player, alice.player, bob.player);
    finishedGame(bob.player, alice.player, alice.player);

    const res = await get('/me/stats', alice.cookie);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ played: 3, wins: 2, losses: 1, draws: 0 });
  });
});

describe('GET /me/game (the current game only)', () => {
  it('a finished game is no longer your game (it is in /me/past-games); a new one is', async () => {
    const alice = await newAccount('alice');
    const bob = await newAccount('bob');
    finishedGame(alice.player, bob.player, bob.player);

    expect((await get('/me/game', alice.cookie)).text).toBe('null');

    const { gameId: waiting } = gameManager.createGame(alice.player, 'black');
    const res = await get('/me/game', alice.cookie);

    expect(res.body).toEqual(expect.objectContaining({ gameId: waiting, status: 'waiting' }));
  });
});
