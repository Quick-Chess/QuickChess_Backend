/**
 * limitRequests (GitHub issue #189): the request limit for our own routes. Each case sends real
 * requests (supertest) to a small Express app with the real error handler and `trust proxy` = 1,
 * as behind nginx. The player is set by a stand-in for requirePlayer (an `X-Player` header);
 * the clock is moved with `Date.now`, never by waiting.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import express, { type RequestHandler } from 'express';
import supertest from 'supertest';
import { errorHandler } from '../../../src/middlewares/error-handler.js';
import { limitRequests } from '../../../src/middlewares/limit-requests.js';

let now = 1_000_000;

beforeEach(() => {
  now = 1_000_000;
  jest.spyOn(Date, 'now').mockImplementation(() => now);
});

afterEach(() => {
  jest.restoreAllMocks();
});

/** A stand-in for requirePlayer: the player named in `X-Player`, if any. */
const setPlayer: RequestHandler = (req, res, next) => {
  const playerId = req.get('X-Player');
  if (playerId) res.locals.player = { playerId };
  next();
};

/** An app with the given routes behind setPlayer, answering 200 { ok: true }. */
function buildApp(addRoutes: (app: express.Express, ok: RequestHandler) => void) {
  const app = express();
  app.set('trust proxy', 1);
  app.use(setPlayer);
  addRoutes(app, (_req, res) => {
    res.json({ ok: true });
  });
  app.use(errorHandler);
  return supertest(app);
}

describe('limitRequests', () => {
  it('per player: the request over the limit gets 429 RATE_LIMITED with Retry-After; others go on', async () => {
    const limit = limitRequests({ limit: 2, windowMs: 60_000, key: 'player' });
    const app = buildApp((a, ok) => a.get('/x', limit, ok));

    expect((await app.get('/x').set('X-Player', 'alice')).status).toBe(200);
    expect((await app.get('/x').set('X-Player', 'alice')).status).toBe(200);
    now += 15_000;
    const refused = await app.get('/x').set('X-Player', 'alice');
    expect(refused.status).toBe(429);
    expect(refused.body.error).toMatchObject({
      code: 'RATE_LIMITED',
      message: 'Too many requests: try again in a minute',
    });
    expect(refused.headers['retry-after']).toBe('45'); // the window ends 45 s later

    expect((await app.get('/x').set('X-Player', 'bob')).status).toBe(200);
  });

  it('per IP address: the client behind the proxy, not the addresses it wrote itself', async () => {
    const limit = limitRequests({ limit: 1, windowMs: 60_000, key: 'ip' });
    const app = buildApp((a, ok) => a.get('/x', limit, ok));
    const from = (forwardedFor: string) => app.get('/x').set('X-Forwarded-For', forwardedFor);

    expect((await from('203.0.113.9')).status).toBe(200);
    expect((await from('203.0.113.9')).status).toBe(429);
    // A client can't escape its count by adding addresses of its own on the left.
    expect((await from('6.6.6.6, 203.0.113.9')).status).toBe(429);
    expect((await from('198.51.100.7')).status).toBe(200);
  });

  it('a new window starts when the last one is over', async () => {
    const limit = limitRequests({ limit: 1, windowMs: 60_000, key: 'player' });
    const app = buildApp((a, ok) => a.get('/x', limit, ok));

    expect((await app.get('/x').set('X-Player', 'alice')).status).toBe(200);
    now += 59_999;
    expect((await app.get('/x').set('X-Player', 'alice')).status).toBe(429);
    now += 1;
    expect((await app.get('/x').set('X-Player', 'alice')).status).toBe(200);
  });

  it('one middleware on two routes shares a count; two middlewares count apart', async () => {
    const shared = limitRequests({ limit: 2, windowMs: 60_000, key: 'player' });
    const own = limitRequests({ limit: 2, windowMs: 60_000, key: 'player' });
    const app = buildApp((a, ok) => {
      a.get('/a', shared, ok);
      a.get('/b', shared, ok);
      a.get('/c', own, ok);
    });
    const send = (path: string) => app.get(path).set('X-Player', 'alice');

    expect((await send('/a')).status).toBe(200);
    expect((await send('/b')).status).toBe(200);
    expect((await send('/a')).status).toBe(429);
    expect((await send('/b')).status).toBe(429);
    expect((await send('/c')).status).toBe(200);
  });

  it('router.use covers every route of the router', async () => {
    const app = buildApp((a, ok) => {
      const router = express.Router();
      router.use(limitRequests({ limit: 1, windowMs: 60_000, key: 'player' }));
      router.get('/one', ok);
      router.get('/two', ok);
      a.use('/r', router);
    });

    expect((await app.get('/r/one').set('X-Player', 'alice')).status).toBe(200);
    expect((await app.get('/r/two').set('X-Player', 'alice')).status).toBe(429);
  });

  it('a route can give its own message', async () => {
    const limit = limitRequests({ limit: 0, windowMs: 3_600_000, key: 'player', message: 'Later' });
    const app = buildApp((a, ok) => a.get('/x', limit, ok));

    const refused = await app.get('/x').set('X-Player', 'alice');
    expect(refused.body.error.message).toBe('Later');
    expect(refused.headers['retry-after']).toBe('3600');
  });

  it('counts whose window is over are deleted on the next request after a window', async () => {
    const limit = limitRequests({ limit: 5, windowMs: 60_000, key: 'player' });
    const app = buildApp((a, ok) => a.get('/x', limit, ok));
    // Map.delete is also used by Node and Express; only the players' keys are the limiter's.
    const spy = jest.spyOn(Map.prototype, 'delete');
    const deletedPlayers = () =>
      spy.mock.calls
        .map(([key]) => key)
        .filter((key) => ['alice', 'bob', 'carol'].includes(String(key)));

    await app.get('/x').set('X-Player', 'alice');
    now += 30_000;
    await app.get('/x').set('X-Player', 'bob');
    expect(deletedPlayers()).toEqual([]); // within the window: nothing is cleaned up

    now += 30_001; // alice's window is over, bob's isn't
    await app.get('/x').set('X-Player', 'carol');
    expect(deletedPlayers()).toEqual(['alice']);
  });

  it('per player on a route without requirePlayer: a 500, the route’s mistake', async () => {
    const limit = limitRequests({ limit: 5, windowMs: 60_000, key: 'player' });
    const app = buildApp((a, ok) => a.get('/x', limit, ok));

    const res = await app.get('/x'); // no X-Player: no player on the request
    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('INTERNAL_ERROR');
  });
});
