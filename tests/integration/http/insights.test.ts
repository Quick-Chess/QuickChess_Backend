/**
 * The Insights endpoints over HTTP (GitHub issue #106): GET /insights/summary and
 * GET /insights/trends. Logged-in players only, counts only, rate-limited.
 */
import { beforeEach, describe, expect, it } from '@jest/globals';
import { createApp } from '../../../src/app.js';
import { clearInsightsCache } from '../../../src/services/insights/insights.service.js';
import { clearLiveMetrics } from '../../../src/services/insights/live-metrics.js';
import { setDatabasePing } from '../../../src/services/insights/server-health.js';
import { gameManager } from '../../../src/services/game-manager.js';
import { clearSavedGames, clearUsers } from '../../support/memory-repositories.js';
import { createTestPlayer } from '../../support/players.js';
import { request } from '../../support/request.js';

const app = createApp();

beforeEach(() => {
  clearInsightsCache();
  clearLiveMetrics();
  gameManager.clear();
  clearUsers();
  clearSavedGames();
  setDatabasePing(async () => {});
});

describe('GET /insights/summary', () => {
  it('needs a login', async () => {
    const res = await request(app).get('/insights/summary');
    expect(res.status).toBe(401);
  });

  it('answers the numbers, with no name, email or id in them', async () => {
    const alice = await createTestPlayer('insights_alice');
    await request(app).get('/me').set('Cookie', alice.cookie); // counts alice as online

    const res = await request(app).get('/insights/summary').set('Cookie', alice.cookie);

    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('private, max-age=10');
    expect(res.body.players).toMatchObject({ online: 1, accounts: { total: 1 } });
    expect(res.body.games).toMatchObject({ live: 0, waiting: 0 });
    expect(res.body.server).toMatchObject({
      database: { status: 'up' },
      connections: 0,
      traffic: { requestsLastHourByClient: { website: 1 } },
    });
    const text = JSON.stringify(res.body);
    expect(text).not.toContain('insights_alice');
    expect(text).not.toContain(alice.playerId);
  });

  it('counts the Home Screen app apart from the website', async () => {
    const alice = await createTestPlayer();
    await request(app)
      .get('/me')
      .set('Cookie', alice.cookie)
      .set('X-QuickChess-Surface', 'home-screen');

    // The Home Screen app sends the header on every request, this one too.
    const res = await request(app)
      .get('/insights/summary')
      .set('Cookie', alice.cookie)
      .set('X-QuickChess-Surface', 'home-screen');

    expect(res.body.apps.requestsLastHourByClient).toEqual({
      website: 0,
      'home-screen': 1,
      android: 0,
    });
    expect(res.body.players.onlineByClient['home-screen']).toBe(1);
  });

  it('refuses more than 30 requests a minute per player', async () => {
    const alice = await createTestPlayer();
    for (let i = 0; i < 30; i++) {
      const ok = await request(app).get('/insights/summary').set('Cookie', alice.cookie);
      expect(ok.status).toBe(200);
    }
    const res = await request(app).get('/insights/summary').set('Cookie', alice.cookie);
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('RATE_LIMITED');
    expect(Number(res.headers['retry-after'])).toBeGreaterThan(0);

    const bob = await createTestPlayer();
    const other = await request(app).get('/insights/summary').set('Cookie', bob.cookie);
    expect(other.status).toBe(200);
  });
});

describe('GET /insights/trends', () => {
  it('needs a login', async () => {
    expect((await request(app).get('/insights/trends')).status).toBe(401);
  });

  it.each([
    ['24h', 3_600],
    ['7d', 3_600],
    ['30d', 86_400],
  ])('range=%s answers steps of %i seconds', async (range, bucketSeconds) => {
    const alice = await createTestPlayer();
    const res = await request(app)
      .get(`/insights/trends?range=${range}&utcOffset=330`)
      .set('Cookie', alice.cookie);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ range, bucketSeconds, previous: { games: 0, signups: 0 } });
    expect(res.body.activity.length).toBeGreaterThan(0);
    expect(res.body.activity.at(-1).signups).toBe(1); // alice
  });

  it.each(['range=1y', 'utcOffset=17', 'utcOffset=900', 'utcOffset=abc'])(
    '%s → 400',
    async (query) => {
      const alice = await createTestPlayer();
      const res = await request(app).get(`/insights/trends?${query}`).set('Cookie', alice.cookie);
      expect(res.status).toBe(400);
    },
  );
});
