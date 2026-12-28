/**
 * Games: create (POST /games), read (GET /games/:id, its players only: #188), cancel
 * (DELETE /games/:id). Joining is the WebSocket message 'join' since #222 (no POST /games/:id/join);
 * here it goes through the same GameManager method (tests/support/join.ts).
 */
import { beforeEach, describe, expect, it } from '@jest/globals';
import { request } from '../../support/request.js';
import { createApp } from '../../../src/app.js';
import { GAME_ID_PATTERN } from '../../../src/game/game-id.js';
import { STARTING_FEN } from '../../../src/game/types.js';
import { waitForGameSaves } from '../../../src/services/game-records.service.js';
import { gameManager } from '../../../src/services/game-manager.js';
import { clearSavedGames, clearUsers } from '../../support/memory-repositories.js';
import { createTestAdmin, createTestPlayer, type TestPlayer } from '../../support/players.js';
import { createSessionFor } from '../../support/test-auth.js';
import { tryTakeSeat } from '../../support/join.js';

const app = createApp();

const newPlayer = () => createTestPlayer();

function createGame(player: TestPlayer, body?: object) {
  const req = request(app).post('/games').set('Cookie', player.cookie);
  return body ? req.send(body) : req;
}

/** Take the seat as the WebSocket's 'join' does, then the player's read: { status, body }. */
async function joinGame(player: TestPlayer, gameId: string) {
  const joined = tryTakeSeat(gameId, player);
  if (joined.status !== 200) return joined;
  const read = await request(app).get(`/games/${gameId}`).set('Cookie', player.cookie);
  return { status: read.status, body: read.body };
}

beforeEach(() => {
  gameManager.clear();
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
describe('GET /games/:id (players; a preview or a spectator view for anyone else, #188 #201)', () => {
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
    await joinGame(bob, created.body.gameId);

    const white = await read(alice, created.body.gameId);
    const black = await read(bob, created.body.gameId);

    expect(white.body).toMatchObject({ status: 'active', yourColor: 'white' });
    expect(black.body).toMatchObject({ status: 'active', yourColor: 'black' });
  });

  it('anyone else, a private game while it waits → 200 a preview to join it: no moves, clocks or ids (#201)', async () => {
    const [alice, carol] = [await newPlayer(), await newPlayer()];
    const waiting = await createGame(alice, { color: 'black' });

    const res = await read(carol, waiting.body.gameId);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      role: 'visitor',
      gameId: waiting.body.gameId,
      status: 'waiting',
      visibility: 'private',
      creator: { name: alice.name },
      creatorColor: 'black',
      timeControl: { initialMs: 600_000, incrementMs: 0 },
      canJoin: true,
      canWatch: false,
    });
    expect(JSON.stringify(res.body)).not.toContain(alice.playerId);
  });

  it('anyone else, a private game being played → 403 GAME_PRIVATE; an unknown id → 404 (#201)', async () => {
    const [alice, bob, carol] = [await newPlayer(), await newPlayer(), await newPlayer()];
    const played = await createGame(alice);
    await joinGame(bob, played.body.gameId);

    const res = await read(carol, played.body.gameId);
    expect(res.status).toBe(403);
    expect(errorOf(res)).toEqual({ code: 'GAME_PRIVATE', message: 'This game is private' });

    const unknown = await read(carol, 'ABCDEFGH');
    expect(unknown.status).toBe(404);
    expect(errorOf(unknown)).toEqual({ code: 'GAME_NOT_FOUND', message: 'Game not found' });
  });

  it('anyone else who has a game of their own → 409 GAME_IN_PROGRESS pointing at theirs, whatever the game (#175)', async () => {
    const [alice, bob, carol, dave] = [
      await newPlayer(),
      await newPlayer(),
      await newPlayer(),
      await newPlayer(),
    ];
    const publicWaiting = await createGame(alice, { visibility: 'public' });
    const publicPlayed = await createGame(bob, { visibility: 'public' });
    await joinGame(dave, publicPlayed.body.gameId);
    const carolsGame = await createGame(carol);

    for (const gameId of [publicWaiting.body.gameId, publicPlayed.body.gameId]) {
      const res = await read(carol, gameId);
      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject({
        code: 'GAME_IN_PROGRESS',
        details: { gameId: carolsGame.body.gameId, status: 'waiting' },
      });
    }
    // Her own game, and the others' own games, still open.
    expect((await read(carol, carolsGame.body.gameId)).status).toBe(200);
    expect((await read(dave, publicPlayed.body.gameId)).status).toBe(200);
  });

  it('free again once their game is cancelled: a public game opens as before', async () => {
    const [alice, carol] = [await newPlayer(), await newPlayer()];
    const publicWaiting = await createGame(alice, { visibility: 'public' });
    const carolsGame = await createGame(carol);
    expect((await read(carol, publicWaiting.body.gameId)).status).toBe(409);

    await request(app)
      .delete(`/games/${carolsGame.body.gameId}`)
      .set('Cookie', carol.cookie)
      .expect(204);

    const res = await read(carol, publicWaiting.body.gameId);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ role: 'visitor', canWatch: true });
  });

  it('an admin who is not in a private game → 403 too (no special access)', async () => {
    const [alice, bob] = [await newPlayer(), await newPlayer()];
    const created = await createGame(alice);
    await joinGame(bob, created.body.gameId);

    const res = await read(await createTestAdmin(), created.body.gameId);

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('GAME_PRIVATE');
  });

  it('a cancelled or finished game → 404 for its players too (a finished one is in past games)', async () => {
    const [alice, bob] = [await newPlayer(), await newPlayer()];
    const cancelled = await createGame(alice);
    await request(app)
      .delete(`/games/${cancelled.body.gameId}`)
      .set('Cookie', alice.cookie)
      .expect(204);
    const finished = await createGame(alice, { color: 'white' });
    await joinGame(bob, finished.body.gameId);
    gameManager.resign(finished.body.gameId, bob.playerId);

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

describe('public and private games (#201)', () => {
  const read = (player: TestPlayer, gameId: string) =>
    request(app).get(`/games/${gameId}`).set('Cookie', player.cookie);

  it('visibility: private when not given; public when asked; never in the body as anything else', async () => {
    // One game per player (#175): each game its own creator.
    const [alice, bob, carol] = [await newPlayer(), await newPlayer(), await newPlayer()];

    const plain = await createGame(alice);
    const publicGame = await createGame(bob, { visibility: 'public' });
    const privateGame = await createGame(carol, { visibility: 'private', color: 'white' });

    expect(plain.body).toMatchObject({ visibility: 'private', role: 'player', spectators: 0 });
    expect(publicGame.body).toMatchObject({ visibility: 'public', role: 'player', spectators: 0 });
    expect(privateGame.body).toMatchObject({ visibility: 'private', yourColor: 'white' });
  });

  it('a visibility other than "public" or "private" → 400 VALIDATION_ERROR', async () => {
    const res = await createGame(await newPlayer(), { visibility: 'friends' });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(JSON.stringify(res.body.error.details)).toContain('visibility');
  });

  it('a public game while it waits → a preview that also offers to watch', async () => {
    const [alice, carol] = [await newPlayer(), await newPlayer()];
    const waiting = await createGame(alice, { color: 'white', visibility: 'public' });

    const res = await read(carol, waiting.body.gameId);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      role: 'visitor',
      visibility: 'public',
      creator: { name: alice.name },
      creatorColor: 'white',
      canJoin: true,
      canWatch: true,
    });
    expect(res.body).not.toHaveProperty('moves');
    expect(res.body).not.toHaveProperty('clock');
  });

  it('a public game being played → the spectator view: the whole game, role spectator, no colour', async () => {
    const [alice, bob, carol] = [await newPlayer(), await newPlayer(), await newPlayer()];
    const played = await createGame(alice, { color: 'white', visibility: 'public' });
    await joinGame(bob, played.body.gameId);

    const res = await read(carol, played.body.gameId);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      gameId: played.body.gameId,
      status: 'active',
      role: 'spectator',
      yourColor: null,
      visibility: 'public',
      spectators: 0,
      white: { name: alice.name },
      black: { name: bob.name },
      moves: [],
    });
    expect(res.body.clock).toBeDefined();
    const body = JSON.stringify(res.body);
    for (const id of [alice.playerId, bob.playerId, carol.playerId]) expect(body).not.toContain(id);
  });

  it('its players keep their own view of a public game (role player, their colour)', async () => {
    const [alice, bob] = [await newPlayer(), await newPlayer()];
    const played = await createGame(alice, { color: 'black', visibility: 'public' });
    await joinGame(bob, played.body.gameId);

    expect((await read(alice, played.body.gameId)).body).toMatchObject({
      role: 'player',
      yourColor: 'black',
    });
    expect((await read(bob, played.body.gameId)).body).toMatchObject({
      role: 'player',
      yourColor: 'white',
    });
  });

  it('two visitors take the one empty seat at once: one plays, the other gets 409 GAME_FULL', async () => {
    const [alice, bob, carol] = [await newPlayer(), await newPlayer(), await newPlayer()];
    const waiting = await createGame(alice, { visibility: 'public' });

    const [first, second] = await Promise.all([
      joinGame(bob, waiting.body.gameId),
      joinGame(carol, waiting.body.gameId),
    ]);

    expect([first.status, second.status].sort()).toEqual([200, 409]);
    const loser = first.status === 409 ? first : second;
    expect(loser.body.error.code).toBe('GAME_FULL');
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

describe('joining (the WebSocket message join, #222; POST /games/:id/join is gone)', () => {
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

  it('POST /games/:id/join no longer exists: 404, and the seat stays empty', async () => {
    const [alice, bob] = [await newPlayer(), await newPlayer()];
    const created = await createGame(alice, { color: 'white' });

    const res = await request(app)
      .post(`/games/${created.body.gameId}/join`)
      .set('Cookie', bob.cookie);

    expect(res.status).toBe(404);
    expect(gameManager.findGame(created.body.gameId)).toMatchObject({
      status: 'waiting',
      black: null,
    });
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

    await joinGame(bob, gameId);
    for (const player of [alice, bob]) {
      const res = await createGame(player);
      expect(res.status).toBe(409);
      expect(res.body.error).toMatchObject(inProgress(gameId, 'active'));
    }
  });

  it('joining while your own game waits: refused, and both games stay as they were', async () => {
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
    await joinGame(bob, gameId);
    gameManager.resign(gameId as string, alice.playerId);

    const next = await createGame(alice).expect(201);
    await joinGame(bob, next.body.gameId);
    await createGame(carol).expect(201);
  });
});
