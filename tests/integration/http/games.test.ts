/**
 * Games: create (POST /games), read (GET /games/:id, its players only: #188), join
 * (POST /games/:id/join), cancel (DELETE /games/:id).
 */
import { beforeEach, describe, expect, it } from '@jest/globals';
import { request } from '../../support/request.js';
import { createApp } from '../../../src/app.js';
import { GAME_ID_PATTERN } from '../../../src/game/game-id.js';
import { STARTING_FEN } from '../../../src/game/types.js';
import { waitForGameSaves } from '../../../src/services/game-records.service.js';
import { clearGames, resign } from '../../../src/services/games.service.js';
import { clearSavedGames, clearUsers } from '../../support/memory-repositories.js';
import { createTestAdmin, createTestPlayer, type TestPlayer } from '../../support/players.js';
import { createSessionFor } from '../../support/test-auth.js';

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
  clearSavedGames();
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
    // Two creators: one game per player (#175).
    const [alice, bob] = [await newPlayer(), await newPlayer()];

    const withRandom = await createGame(alice, { color: 'random' });
    const withoutBody = await createGame(bob);

    for (const [res, creator] of [
      [withRandom, alice],
      [withoutBody, bob],
    ] as const) {
      expect(res.status).toBe(201);
      expect(['white', 'black']).toContain(res.body.yourColor);
      expect(res.body[res.body.yourColor]).toEqual({ name: creator.name });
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

// GitHub issue #188: a live game is for its players only; anyone else is told the same as for an
// id with no live game.
describe('GET /games/:id (its players only)', () => {
  const read = (player: TestPlayer, gameId: string) =>
    request(app).get(`/games/${gameId}`).set('Cookie', player.cookie);

  /** The error body without its request id, which differs on every request. */
  const errorOf = (res: { body: { error: Record<string, unknown> } }) => {
    const { requestId: _requestId, ...rest } = res.body.error;
    return rest;
  };

  it('no session → 401 MISSING_TOKEN, and nothing about the game (or whether it exists)', async () => {
    const created = await createGame(await newPlayer());

    const known = await request(app).get(`/games/${created.body.gameId}`);
    const unknown = await request(app).get('/games/ABCDEFGH');

    expect(known.status).toBe(401);
    expect(known.body.error.code).toBe('MISSING_TOKEN');
    expect(errorOf(known)).toEqual(errorOf(unknown));
  });

  it('a session ended by a sign-in on another device → 401 SIGNED_IN_ELSEWHERE', async () => {
    const alice = await newPlayer();
    const created = await createGame(alice);
    await createSessionFor(alice.playerId);

    const res = await read(alice, created.body.gameId);

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('SIGNED_IN_ELSEWHERE');
  });

  it('a banned player (sessions ended) → 401', async () => {
    const alice = await newPlayer();
    const created = await createGame(alice);
    const admin = await createTestAdmin();
    await request(app)
      .post(`/admin/users/${alice.name}/ban`)
      .set('Cookie', admin.cookie)
      .send({ reason: 'cheating', days: 7 })
      .expect(200);

    expect((await read(alice, created.body.gameId)).status).toBe(401);
  });

  it('the creator, while it waits → 200 with yourColor', async () => {
    const alice = await newPlayer();
    const created = await createGame(alice, { color: 'black' });

    const res = await read(alice, created.body.gameId);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      gameId: created.body.gameId,
      status: 'waiting',
      black: { name: alice.name },
      white: null,
      yourColor: 'black',
    });
    expect(JSON.stringify(res.body)).not.toContain(alice.playerId);
  });

  it('White and Black once it is played → 200, each with their own colour', async () => {
    const [alice, bob] = [await newPlayer(), await newPlayer()];
    const created = await createGame(alice, { color: 'white' });
    await joinGame(bob, created.body.gameId).expect(200);

    const white = await read(alice, created.body.gameId);
    const black = await read(bob, created.body.gameId);

    expect(white.body).toMatchObject({ status: 'active', yourColor: 'white' });
    expect(black.body).toMatchObject({ status: 'active', yourColor: 'black' });
  });

  it('anyone else (waiting or played) → 404, the same answer as an id with no live game', async () => {
    const [alice, bob, carol, dave] = [
      await newPlayer(),
      await newPlayer(),
      await newPlayer(),
      await newPlayer(),
    ];
    const waiting = await createGame(alice);
    const played = await createGame(dave); // one game per player (#175)
    await joinGame(bob, played.body.gameId).expect(200);

    const unknown = await read(carol, 'ABCDEFGH');
    for (const gameId of [waiting.body.gameId, played.body.gameId]) {
      const res = await read(carol, gameId);
      expect(res.status).toBe(404);
      expect(errorOf(res)).toEqual(errorOf(unknown));
    }
    expect(errorOf(unknown)).toEqual({ code: 'GAME_NOT_FOUND', message: 'Game not found' });
  });

  it('an admin who is not in the game → 404 too (no special access)', async () => {
    const created = await createGame(await newPlayer());

    const res = await read(await createTestAdmin(), created.body.gameId);

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('GAME_NOT_FOUND');
  });

  it('a cancelled or finished game → 404 for its players too (a finished one is in past games)', async () => {
    const [alice, bob] = [await newPlayer(), await newPlayer()];
    const cancelled = await createGame(alice);
    await request(app)
      .delete(`/games/${cancelled.body.gameId}`)
      .set('Cookie', alice.cookie)
      .expect(204);
    const finished = await createGame(alice, { color: 'white' });
    await joinGame(bob, finished.body.gameId).expect(200);
    resign(finished.body.gameId, bob.playerId);

    expect((await read(alice, cancelled.body.gameId)).status).toBe(404);
    expect((await read(alice, finished.body.gameId)).status).toBe(404);
    await waitForGameSaves();
    const past = await request(app)
      .get(`/me/past-games/${finished.body.gameId}`)
      .set('Cookie', alice.cookie);
    expect(past.status).toBe(200);
  });

  it.each(['short', 'toolongid', 'ABCDEFG0', 'ABCD-FGH'])('malformed id %j → 400', async (id) => {
    const res = await read(await newPlayer(), id);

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
    const afterwards = await request(app)
      .get(`/games/${created.body.gameId}`)
      .set('Cookie', alice.cookie);
    expect(afterwards.status).toBe(404);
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

  it('someone else → 404 (as for no such game, #188) and the game stays; no session → 401; a malformed id → 400', async () => {
    const alice = await newPlayer();
    const created = await createGame(alice);

    const stranger = await cancel(await newPlayer(), created.body.gameId);
    const noSession = await request(app).delete(`/games/${created.body.gameId}`);
    const malformed = await cancel(await newPlayer(), 'bad');

    expect(stranger.status).toBe(404);
    expect(stranger.body.error.code).toBe('GAME_NOT_FOUND');
    expect(noSession.status).toBe(401);
    expect(malformed.status).toBe(400);
    const stillThere = await request(app)
      .get(`/games/${created.body.gameId}`)
      .set('Cookie', alice.cookie);
    expect(stillThere.body.status).toBe('waiting');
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

describe('one game per player (#175): 409 GAME_IN_PROGRESS with your game', () => {
  const inProgress = (gameId: string, status: 'waiting' | 'active') => ({
    code: 'GAME_IN_PROGRESS',
    message: 'You already have a game: finish or cancel it first',
    details: { gameId, status },
  });

  it('POST /games while your game waits, then while it is played', async () => {
    const [alice, bob] = [await newPlayer(), await newPlayer()];
    const { gameId } = (await createGame(alice, { color: 'white' }).expect(201)).body;

    const again = await createGame(alice, { color: 'black' });
    expect(again.status).toBe(409);
    expect(again.body.error).toMatchObject(inProgress(gameId, 'waiting'));

    await joinGame(bob, gameId).expect(200);
    for (const player of [alice, bob]) {
      const res = await createGame(player);
      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject(inProgress(gameId, 'active'));
    }
  });

  it('POST /games/:id/join while your own game waits: refused, and both games stay as they were', async () => {
    const [alice, bob] = [await newPlayer(), await newPlayer()];
    const alices = (await createGame(alice).expect(201)).body.gameId as string;
    const bobs = (await createGame(bob).expect(201)).body.gameId as string;

    const res = await joinGame(bob, alices);
    expect(res.status).toBe(409);
    expect(res.body.error).toMatchObject(inProgress(bobs, 'waiting'));

    expect((await joinGame(alice, alices)).body.status).toBe('waiting'); // her own link still works
    expect((await joinGame(bob, bobs)).body.status).toBe('waiting');
  });

  it('free again once the game is over: create and join work', async () => {
    const [alice, bob, carol] = [await newPlayer(), await newPlayer(), await newPlayer()];
    const { gameId } = (await createGame(alice).expect(201)).body;
    await joinGame(bob, gameId).expect(200);
    resign(gameId as string, alice.playerId);

    const next = await createGame(alice).expect(201);
    await joinGame(bob, next.body.gameId).expect(200);
    await createGame(carol).expect(201);
  });
});
