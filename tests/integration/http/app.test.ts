/**
 * Integration tests: the full Express pipeline (middleware → routes → error handler),
 * exercised in memory via supertest — no port is opened. This is what keeping
 * createApp() separate from server.ts makes possible.
 */
import { afterEach, describe, expect, it } from '@jest/globals';
import { Router } from 'express';
import supertest from 'supertest';
import { request, TEST_ORIGIN } from '../../support/request.js';
import { createApp } from '../../../src/app.js';
import { NotFoundError } from '../../../src/lib/errors/index.js';
import { setLogListener, type LogDetails } from '../../../src/lib/logger/index.js';

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

describe('default app', () => {
  const app = createApp();

  it('GET /health → 200', async () => {
    const res = await request(app).get('/health');

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok' });
    expect(typeof res.body.uptimeSeconds).toBe('number');
  });

  // Tests have no database (DATABASE_URL points at a closed port, tests/setup-env.ts), so this
  // is the "not ready" answer. The "ready" answer needs a real database.
  it('GET /health/ready with the database unreachable → 503 "unavailable"', async () => {
    const res = await request(app).get('/health/ready');

    expect(res.status).toBe(503);
    expect(res.body).toEqual({ status: 'unavailable', reason: 'database unreachable' });
  });

  it('unknown route → 404 in the standard error shape, with matching request id', async () => {
    const res = await request(app).get('/does-not-exist');

    expect(res.status).toBe(404);
    expect(res.body).toEqual({
      error: {
        code: 'ROUTE_NOT_FOUND',
        message: 'Route GET /does-not-exist not found',
        requestId: res.headers['x-request-id'],
      },
    });
  });

  describe('request id', () => {
    it('generates a UUID when none is sent', async () => {
      const res = await request(app).get('/health');
      expect(res.headers['x-request-id']).toMatch(UUID);
    });

    it('reuses a safe incoming X-Request-Id', async () => {
      const res = await request(app).get('/health').set('X-Request-Id', 'gateway-abc-123');
      expect(res.headers['x-request-id']).toBe('gateway-abc-123');
    });

    it.each(['has spaces', 'x'.repeat(129), '<script>'])(
      'replaces an unsafe incoming id (%s)',
      async (unsafe) => {
        const res = await request(app).get('/health').set('X-Request-Id', unsafe);
        expect(res.headers['x-request-id']).toMatch(UUID);
      },
    );
  });

  describe('body parsing', () => {
    it('malformed JSON → 400 INVALID_JSON (not a 500)', async () => {
      const res = await request(app)
        .post('/health')
        .set('Content-Type', 'application/json')
        .send('{bad json');

      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('INVALID_JSON');
    });

    it('payload over 100kb → 413 PAYLOAD_TOO_LARGE', async () => {
      const res = await request(app)
        .post('/health')
        .set('Content-Type', 'application/json')
        .send(JSON.stringify({ data: 'x'.repeat(110 * 1024) }));

      expect(res.status).toBe(413);
      expect(res.body.error.code).toBe('PAYLOAD_TOO_LARGE');
    });
  });

  it('sets security headers and hides X-Powered-By', async () => {
    const res = await request(app).get('/health');

    expect(res.headers['x-powered-by']).toBeUndefined();
    expect(res.headers['x-content-type-options']).toBe('nosniff');
  });

  describe('which pages may call the API (CORS_ORIGINS)', () => {
    it('an origin in CORS_ORIGINS may read the answers', async () => {
      const res = await request(app).get('/health');
      expect(res.headers['access-control-allow-origin']).toBe(TEST_ORIGIN);
    });

    it('any other origin may not', async () => {
      const res = await supertest(app).get('/health').set('Origin', 'https://evil.example');
      expect(res.headers['access-control-allow-origin']).toBeUndefined();
    });

    it('a request that changes something from another origin → 403 FORBIDDEN_ORIGIN', async () => {
      const res = await supertest(app).post('/games').set('Origin', 'https://evil.example');
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN_ORIGIN');
    });

    it('a request that changes something without an Origin → 403 FORBIDDEN_ORIGIN', async () => {
      const res = await supertest(app).post('/games');
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('FORBIDDEN_ORIGIN');
    });

    it("the backend's own origin is allowed", async () => {
      const res = await supertest(app)
        .post('/games')
        .set('Host', 'api.example.com')
        .set('Origin', 'https://api.example.com');
      expect(res.status).not.toBe(403);
    });

    it('reading without an Origin is allowed (e.g. an uptime check)', async () => {
      const res = await supertest(app).get('/health');
      expect(res.status).toBe(200);
    });
  });

  it('lets browser JavaScript read X-Request-Id, Retry-After and X-Retry-After (#5)', async () => {
    const res = await request(app).get('/health');
    expect(res.headers['access-control-expose-headers']).toBe(
      'X-Request-Id,Retry-After,X-Retry-After',
    );
  });
});

describe('error handling with custom routes', () => {
  const router = Router();
  router.get('/missing', async () => {
    await Promise.resolve();
    throw new NotFoundError('Game not found', { code: 'GAME_NOT_FOUND' });
  });
  router.get('/bug', async () => {
    await Promise.resolve();
    throw new TypeError("Cannot read properties of undefined (reading 'id')");
  });
  // Like an error from an outside API client: "the OTHER server said 404".
  router.get('/outside-api', async () => {
    await Promise.resolve();
    throw Object.assign(new Error('Payment not found at provider'), { status: 404 });
  });

  // JavaScript lets code throw anything, not only Error objects. (Not null or undefined: Express
  // takes those as "no error" and goes on to the next route, so they end as 404 ROUTE_NOT_FOUND.
  // Nothing in the app throws them.)
  const thrownValues: [string, unknown][] = [
    ['a string', 'something broke'],
    ['a number', 42],
    ['a plain object', { some: 'object' }],
  ];
  for (const [name, value] of thrownValues) {
    router.get(`/throws/${name.replaceAll(' ', '-')}`, () => {
      throw value;
    });
  }

  const app = createApp({ router });

  it.each(thrownValues)('throwing %s (not an Error) → a generic 500', async (name) => {
    const res = await request(app).get(`/throws/${name.replaceAll(' ', '-')}`);

    expect(res.status).toBe(500);
    expect(res.body.error).toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'Internal server error',
    });
  });

  it('an AppError thrown in an async handler becomes its status + code', async () => {
    const res = await request(app).get('/missing');

    expect(res.status).toBe(404);
    expect(res.body.error).toMatchObject({ code: 'GAME_NOT_FOUND', message: 'Game not found' });
  });

  it('a bug becomes a generic 500 — the real message never reaches the client', async () => {
    const res = await request(app).get('/bug');

    expect(res.status).toBe(500);
    expect(res.body.error).toMatchObject({
      code: 'INTERNAL_ERROR',
      message: 'Internal server error',
    });
    expect(JSON.stringify(res.body)).not.toContain('Cannot read properties');
  });

  it('a 4xx from an outside service is OUR problem → 500, not blamed on the client', async () => {
    const res = await request(app).get('/outside-api');

    expect(res.status).toBe(500);
    expect(res.body.error.code).toBe('INTERNAL_ERROR');
    expect(JSON.stringify(res.body)).not.toContain('Payment not found');
  });
});

// GitHub issue #6: tests run with TRUST_PROXY_HOPS=1, the production value (one nginx).
describe("the client's IP in the request log", () => {
  const app = createApp();
  afterEach(() => setLogListener(undefined));

  /** The `ip` of the request log line of GET /app/version, sent with this X-Forwarded-For. */
  async function readLoggedIp(forwardedFor?: string): Promise<unknown> {
    const logs: LogDetails[] = [];
    setLogListener((entry) => logs.push(entry.details));
    const req = request(app).get('/app/version');
    if (forwardedFor !== undefined) req.set('X-Forwarded-For', forwardedFor);
    await req.expect(200);

    const line = logs.find((log) => log.message === 'request completed');
    return line?.data.ip;
  }

  it('behind nginx: the address nginx appended, not what the client sent', async () => {
    expect(await readLoggedIp('6.6.6.6, 203.0.113.9')).toBe('203.0.113.9');
  });

  it('without the header: the connected address', async () => {
    expect(await readLoggedIp()).toMatch(/127\.0\.0\.1|::1/);
  });
});
