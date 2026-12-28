/**
 * GET /games/spectate (GitHub issue #243): the Spectate list over HTTP: who may ask, the answer's
 * shape, `waiting=false`, a bad query, and the request limit (30 a minute per player). What is
 * listed and in which order: tests/unit/services/spectate-list.test.ts.
 */
import { beforeEach, describe, expect, it } from '@jest/globals';
import { createApp } from '../../../src/app.js';
import { gameManager } from '../../../src/services/game-manager.js';
import { takeSeat } from '../../support/join.js';
import { clearUsers } from '../../support/memory-repositories.js';
import { createTestPlayer, type TestPlayer } from '../../support/players.js';
import { request } from '../../support/request.js';

const app = createApp();

beforeEach(() => {
  gameManager.clear();
  clearUsers();
});

const list = (player: TestPlayer, query = '') =>
  request(app).get(`/games/spectate${query}`).set('Cookie', player.cookie);

async function publicGame(state: 'waiting' | 'active') {
  const alice = await createTestPlayer();
  const res = await request(app)
    .post('/games')
    .set('Cookie', alice.cookie)
    .send({ color: 'white', visibility: 'public' });
  const gameId = res.body.gameId as string;
  if (state === 'active') takeSeat(gameId, await createTestPlayer());
  return { gameId, alice };
}

describe('GET /games/spectate', () => {
  it('not signed in → 401', async () => {
    await request(app).get('/games/spectate').expect(401);
  });

  it('200 { games }: tiles with names only (no ids), no moves or clocks', async () => {
    const { gameId, alice } = await publicGame('active');

    const res = await list(await createTestPlayer()).expect(200);

    expect(res.body).toEqual({
      games: [
        {
          gameId,
          status: 'active',
          white: { name: alice.name },
          black: { name: expect.any(String) },
          bot: null,
          timeControl: { initialMs: 600_000, incrementMs: 0 },
          moves: 0,
          spectators: 0,
          createdAt: expect.any(String),
          startedAt: expect.any(String),
        },
      ],
    });
    expect(JSON.stringify(res.body)).not.toContain(alice.playerId);
  });

  it('waiting games are listed unless waiting=false', async () => {
    const played = await publicGame('active');
    const waiting = await publicGame('waiting');
    const viewer = await createTestPlayer();

    const all = await list(viewer).expect(200);
    const playedOnly = await list(viewer, '?waiting=false').expect(200);

    expect(all.body.games.map((g: { gameId: string }) => g.gameId)).toEqual([
      played.gameId,
      waiting.gameId,
    ]);
    expect(playedOnly.body.games.map((g: { gameId: string }) => g.gameId)).toEqual([played.gameId]);
  });

  it('an empty list when nothing can be watched', async () => {
    expect((await list(await createTestPlayer()).expect(200)).body).toEqual({ games: [] });
  });

  it('waiting=maybe → 400 VALIDATION_ERROR', async () => {
    const res = await list(await createTestPlayer(), '?waiting=maybe').expect(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });

  it('"spectate" is not read as a game id (the route comes before /games/:id)', async () => {
    const res = await list(await createTestPlayer()).expect(200);
    expect(res.body).toHaveProperty('games');
  });

  it('31 requests in a minute → 429 RATE_LIMITED (the list refreshes every 10 s)', async () => {
    const viewer = await createTestPlayer();
    for (let i = 0; i < 30; i++) await list(viewer).expect(200);

    const res = await list(viewer).expect(429);

    expect(res.body.error.code).toBe('RATE_LIMITED');
  });
});
