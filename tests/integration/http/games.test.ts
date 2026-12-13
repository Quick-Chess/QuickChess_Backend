/**
 * Games: create (POST /games), look (GET /games/:id), join (POST /games/:id/join).
 */
import { beforeEach, describe, expect, it } from '@jest/globals';
import { request } from '../../support/request.js';
import { createApp } from '../../../src/app.js';
import { GAME_ID_PATTERN } from '../../../src/game/game-id.js';
import { STARTING_FEN } from '../../../src/game/types.js';
import { clearGames } from '../../../src/services/games.service.js';
import { clearUsers } from '../../support/memory-repositories.js';
import { createTestPlayer, type TestPlayer } from '../../support/players.js';

const app = createApp();

const newPlayer = () => createTestPlayer();

function createGame(player: TestPlayer, body?: object) {
  const req = request(app).post('/games').set('Cookie', player.cookie);
  return body ? req.send(body) : req;
}

function joinGame(player: TestPlayer, gameId: string) {
  return request(app).post(`/games/${gameId}/join`).set('Cookie', player.cookie);
}

beforeEach(() => {
  clearGames();
  clearUsers();
});

describe('POST /games', () => {
  it('creates a waiting game with the creator in the chosen seat', async () => {
    const alice = await newPlayer();

    const res = await createGame(alice, { color: 'black' });

    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      gameId: expect.stringMatching(GAME_ID_PATTERN),
      status: 'waiting',
      white: null,
      black: { name: alice.name },
      timeControl: { initialMs: 600_000, incrementMs: 0 },
      fen: STARTING_FEN,
      turn: 'white',
      moves: [],
      clock: { whiteMs: 600_000, blackMs: 600_000, running: null },
      drawOffer: null,
      result: null,
      startedAt: null,
      endedAt: null,
      firstMoveMsLeft: null,
      yourColor: 'black',
    });
  });

  it("never exposes a player's id or token", async () => {
    const alice = await newPlayer();

    const res = await createGame(alice, { color: 'white' });

    const body = JSON.stringify(res.body);
    expect(body).not.toContain(alice.playerId);
    expect(body).not.toContain(alice.cookie.split('=')[1]);
  });

  it('"random" (and no body at all) seats the creator as white or black', async () => {
    const alice = await newPlayer();

    const withRandom = await createGame(alice, { color: 'random' });
    const withoutBody = await createGame(alice);

    for (const res of [withRandom, withoutBody]) {
      expect(res.status).toBe(201);
      expect(['white', 'black']).toContain(res.body.yourColor);
      expect(res.body[res.body.yourColor]).toEqual({ name: alice.name });
    }
  });

  it('rejects an unknown color with 400', async () => {
    const alice = await newPlayer();

    const res = await createGame(alice, { color: 'green' });

    expect(res.status).toBe(400);
    expect(res.body.error.details).toEqual([expect.objectContaining({ path: 'color' })]);
  });

  it('requires a login', async () => {
    const res = await request(app).post('/games').send({ color: 'white' });

    expect(res.status).toBe(401);
  });

  it('gives every game a different id', async () => {
    const alice = await newPlayer();

    const first = await createGame(alice);
    const second = await createGame(alice);

    expect(first.body.gameId).not.toBe(second.body.gameId);
  });
});

describe('GET /games/:id', () => {
  it('returns the game to anyone, without a token', async () => {
    const alice = await newPlayer();
    const created = await createGame(alice, { color: 'white' });

    const res = await request(app).get(`/games/${created.body.gameId}`);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ gameId: created.body.gameId, status: 'waiting' });
    expect(res.body).not.toHaveProperty('yourColor');
  });

  it('unknown id → 404 GAME_NOT_FOUND', async () => {
    const res = await request(app).get('/games/ABCDEFGH');

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('GAME_NOT_FOUND');
  });

  it.each(['short', 'toolongid', 'ABCDEFG0', 'ABCD-FGH'])('malformed id %j → 400', async (id) => {
    const res = await request(app).get(`/games/${id}`);

    expect(res.status).toBe(400);
    expect(res.body.error.details).toEqual([{ path: 'id', message: 'Must be a valid game id' }]);
  });
});

describe('DELETE /games/:id (cancel before anyone joined)', () => {
  const cancel = (player: TestPlayer, gameId: string) =>
    request(app).delete(`/games/${gameId}`).set('Cookie', player.cookie);

  it('the creator → 204; the link no longer works', async () => {
    const alice = await newPlayer();
    const created = await createGame(alice, { color: 'white' });

    const res = await cancel(alice, created.body.gameId);

    expect(res.status).toBe(204);
    expect((await request(app).get(`/games/${created.body.gameId}`)).status).toBe(404);
    expect((await joinGame(await newPlayer(), created.body.gameId)).status).toBe(404);
  });

  it('the opponent already joined → 409 GAME_NOT_WAITING', async () => {
    const alice = await newPlayer();
    const created = await createGame(alice);
    await joinGame(await newPlayer(), created.body.gameId);

    const res = await cancel(alice, created.body.gameId);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('GAME_NOT_WAITING');
  });

  it('someone else → 403; no token → 401; a malformed id → 400', async () => {
    const created = await createGame(await newPlayer());

    const stranger = await cancel(await newPlayer(), created.body.gameId);
    const noToken = await request(app).delete(`/games/${created.body.gameId}`);
    const malformed = await cancel(await newPlayer(), 'bad');

    expect(stranger.status).toBe(403);
    expect(stranger.body.error.code).toBe('NOT_A_PLAYER');
    expect(noToken.status).toBe(401);
    expect(malformed.status).toBe(400);
  });
});

describe('POST /games/:id/join', () => {
  it('seats the second player in the empty seat and starts the game', async () => {
    const alice = await newPlayer();
    const bob = await newPlayer();
    const created = await createGame(alice, { color: 'white' });

    const res = await joinGame(bob, created.body.gameId);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      status: 'active',
      white: { name: alice.name },
      black: { name: bob.name },
      startedAt: expect.any(String),
      yourColor: 'black',
    });
    // White now has 60 s for the first move (a few ms may have passed).
    expect(res.body.firstMoveMsLeft).toBeGreaterThan(59_000);
    expect(res.body.firstMoveMsLeft).toBeLessThanOrEqual(60_000);
    expect(res.body).not.toHaveProperty('firstMoveDeadline');
  });

  it('fills the white seat when the creator chose black', async () => {
    const alice = await newPlayer();
    const bob = await newPlayer();
    const created = await createGame(alice, { color: 'black' });

    const res = await joinGame(bob, created.body.gameId);

    expect(res.body).toMatchObject({ white: { name: bob.name }, yourColor: 'white' });
  });

  it('is harmless for someone already in the game (creator, or a retry)', async () => {
    const alice = await newPlayer();
    const bob = await newPlayer();
    const created = await createGame(alice, { color: 'white' });

    const creatorJoins = await joinGame(alice, created.body.gameId);
    expect(creatorJoins.status).toBe(200);
    expect(creatorJoins.body).toMatchObject({ status: 'waiting', black: null, yourColor: 'white' });

    await joinGame(bob, created.body.gameId);
    const retry = await joinGame(bob, created.body.gameId);
    expect(retry.status).toBe(200);
    expect(retry.body).toMatchObject({ status: 'active', yourColor: 'black' });
  });

  it('a third player → 409 GAME_FULL', async () => {
    const [alice, bob, carol] = [await newPlayer(), await newPlayer(), await newPlayer()];
    const created = await createGame(alice);
    await joinGame(bob, created.body.gameId);

    const res = await joinGame(carol, created.body.gameId);

    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('GAME_FULL');
  });

  it('unknown game → 404 GAME_NOT_FOUND', async () => {
    const bob = await newPlayer();

    const res = await joinGame(bob, 'ABCDEFGH');

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('GAME_NOT_FOUND');
  });

  it('requires a login', async () => {
    const alice = await newPlayer();
    const created = await createGame(alice);

    const res = await request(app).post(`/games/${created.body.gameId}/join`);

    expect(res.status).toBe(401);
  });
});
