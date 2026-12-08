/**
 * An account's finished games over HTTP: GET /me/past-games (by page, filter by result),
 * GET /me/past-games/:id (one game for the replay), GET /me/stats.
 *
 * Accounts are created directly (no bcrypt, these tests are not about passwords) and games
 * are played through the games service; saved games are kept in memory (tests/support/).
 */
import { beforeEach, describe, expect, it } from '@jest/globals';
import request from 'supertest';
import { createApp } from '../../../src/app.js';
import type { Player } from '../../../src/game/types.js';
import { createLoginToken } from '../../../src/lib/auth/tokens.js';
import { clearSavedGames, clearUsers } from '../../support/memory-repositories.js';
import { createUser } from '../../../src/repositories/users.repository.js';
import {
  clearGames,
  createGame,
  joinGame,
  makeMove,
  resign,
} from '../../../src/services/games.service.js';
import { clearGuests } from '../../../src/services/guests.service.js';

const app = createApp();

beforeEach(() => {
  clearGames();
  clearGuests();
  clearUsers();
  clearSavedGames();
});

interface TestAccount {
  player: Player;
  token: string;
}

async function newAccount(username: string): Promise<TestAccount> {
  const user = await createUser({
    username,
    email: `${username}@example.com`,
    passwordHash: 'not-used',
  });
  return {
    player: { playerId: user.id, name: username, kind: 'user' },
    token: await createLoginToken(user.id),
  };
}

async function newGuestToken(): Promise<string> {
  return (await request(app).post('/guests')).body.token;
}

/** White plays e4, then `loser` resigns. Returns the game id. */
function finishedGame(white: Player, black: Player, loser: Player): string {
  const { gameId } = createGame(white, 'white');
  joinGame(gameId, black);
  makeMove(gameId, white.playerId, { from: 'e2', to: 'e4' });
  resign(gameId, loser.playerId);
  return gameId;
}

const get = (path: string, token?: string) => {
  const req = request(app).get(path);
  return token ? req.set('Authorization', `Bearer ${token}`) : req;
};

describe('GET /me/past-games', () => {
  it('lists the account games with paging info; result= filters them', async () => {
    const alice = await newAccount('alice');
    const bob = await newAccount('bob');
    const won = finishedGame(alice.player, bob.player, bob.player);
    const lost = finishedGame(alice.player, bob.player, alice.player);

    const all = await get('/me/past-games', alice.token);
    const wins = await get('/me/past-games?result=win', alice.token);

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
          opponent: { name: 'bob', kind: 'user' },
          result: { winner: 'white', reason: 'resignation' },
          outcome: 'win',
          movesPlayed: 1,
          hasMoves: true,
          endedAt: expect.any(String),
        },
      ],
    });
  });

  it('page= picks the page; past the end → an empty list, not an error', async () => {
    const alice = await newAccount('alice');

    const res = await get('/me/past-games?page=3', alice.token);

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

    const res = await get(`/me/past-games?${query}`, alice.token);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.details).toEqual([expect.objectContaining({ path: field })]);
  });

  it('a guest → 403 ACCOUNT_REQUIRED; no token → 401', async () => {
    const guest = await get('/me/past-games', await newGuestToken());
    const nobody = await get('/me/past-games');

    expect(guest.status).toBe(403);
    expect(guest.body.error.code).toBe('ACCOUNT_REQUIRED');
    expect(nobody.status).toBe(401);
  });
});

describe('GET /me/past-games/:id', () => {
  it('one of your games → the game with its moves', async () => {
    const alice = await newAccount('alice');
    const bob = await newAccount('bob');
    const gameId = finishedGame(alice.player, bob.player, bob.player);

    const res = await get(`/me/past-games/${gameId}`, bob.token);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      gameId,
      white: { name: 'alice', kind: 'user' },
      black: { name: 'bob', kind: 'user' },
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

    const others = await get(`/me/past-games/${gameId}`, carol.token);
    const unknown = await get('/me/past-games/ABCDEFGH', carol.token);

    for (const res of [others, unknown]) {
      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('GAME_NOT_FOUND');
    }
  });

  it('a malformed id → 400; a guest → 403 ACCOUNT_REQUIRED', async () => {
    const alice = await newAccount('alice');

    const malformed = await get('/me/past-games/bad-id', alice.token);
    const guest = await get('/me/past-games/ABCDEFGH', await newGuestToken());

    expect(malformed.status).toBe(400);
    expect(guest.status).toBe(403);
    expect(guest.body.error.code).toBe('ACCOUNT_REQUIRED');
  });
});

describe('GET /me/stats', () => {
  it('wins, losses and draws of the account', async () => {
    const alice = await newAccount('alice');
    const bob = await newAccount('bob');
    finishedGame(alice.player, bob.player, bob.player);
    finishedGame(bob.player, alice.player, bob.player);
    finishedGame(bob.player, alice.player, alice.player);

    const res = await get('/me/stats', alice.token);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ played: 3, wins: 2, losses: 1, draws: 0 });
  });

  it('a guest → 403 ACCOUNT_REQUIRED', async () => {
    const res = await get('/me/stats', await newGuestToken());

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('ACCOUNT_REQUIRED');
  });
});

describe('GET /me/games (current games only)', () => {
  it('a finished game is no longer listed (it is in /me/past-games)', async () => {
    const alice = await newAccount('alice');
    const bob = await newAccount('bob');
    finishedGame(alice.player, bob.player, bob.player);
    const { gameId: waiting } = createGame(alice.player, 'black');

    const res = await get('/me/games', alice.token);

    expect(res.body).toEqual([expect.objectContaining({ gameId: waiting, status: 'waiting' })]);
  });
});
