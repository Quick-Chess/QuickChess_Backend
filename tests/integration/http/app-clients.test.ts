/**
 * Clients other than the website's own page: CORS and CSRF for the website's origin, where the
 * Android app's page also runs (frontend #136), and the Home Screen app's header (#106).
 */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import supertest from 'supertest';
import { createApp } from '../../../src/app.js';
import { clearGames } from '../../../src/services/games.service.js';
import { clearUsers } from '../../support/memory-repositories.js';
import { createTestPlayer } from '../../support/players.js';
import { TEST_ORIGIN } from '../../support/request.js';

jest.setTimeout(20_000);

const app = createApp();

beforeEach(() => {
  clearUsers();
  clearGames();
});

const alice = { username: 'alice_app', email: 'alice.app@example.com', password: 'correct horse' };

describe('login', () => {
  it('sets cookies and puts no tokens in the body', async () => {
    const res = await supertest(app).post('/auth/signup').set('Origin', TEST_ORIGIN).send(alice);
    expect(res.status).toBe(201);
    expect(res.body.tokens).toBeUndefined();
    expect(res.headers['set-cookie']).toBeDefined();
  });
});

describe('CSRF and CORS', () => {
  it('a change from another site with the session cookie is refused (403)', async () => {
    const player = await createTestPlayer();
    const res = await supertest(app)
      .post('/games')
      .set('Origin', 'https://evil.example')
      .set('Cookie', player.cookie)
      .send({ color: 'white' });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN_ORIGIN');
  });

  it('preflight: the website is allowed WITH credentials; other sites not at all', async () => {
    const sitePreflight = await supertest(app)
      .options('/games')
      .set('Origin', TEST_ORIGIN)
      .set('Access-Control-Request-Method', 'POST');
    expect(sitePreflight.headers['access-control-allow-origin']).toBe(TEST_ORIGIN);
    expect(sitePreflight.headers['access-control-allow-credentials']).toBe('true');
    // Browsers may reuse the answer for 10 minutes (custom headers need a preflight, #106).
    expect(sitePreflight.headers['access-control-max-age']).toBe('600');

    const homeScreen = await supertest(app)
      .options('/me')
      .set('Origin', TEST_ORIGIN)
      .set('Access-Control-Request-Method', 'GET')
      .set('Access-Control-Request-Headers', 'x-quickchess-surface');
    expect(homeScreen.headers['access-control-allow-headers']).toBe('x-quickchess-surface');

    const other = await supertest(app)
      .options('/games')
      .set('Origin', 'https://evil.example')
      .set('Access-Control-Request-Method', 'POST');
    expect(other.headers['access-control-allow-origin']).toBeUndefined();
  });

  it('the old app page (https://localhost) is just another site now (GitHub issue #157)', async () => {
    const preflight = await supertest(app)
      .options('/games')
      .set('Origin', 'https://localhost')
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'authorization,x-quickchess-client');
    expect(preflight.headers['access-control-allow-origin']).toBeUndefined();

    const player = await createTestPlayer();
    const res = await supertest(app)
      .post('/games')
      .set('Origin', 'https://localhost')
      .set('X-QuickChess-Client', 'android/1.9.0')
      .set('Cookie', player.cookie)
      .send({ color: 'white' });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN_ORIGIN');
  });
});

// The Android app's token login is gone (GitHub issue #157): the pieces an old app sends are
// ignored, and only the session cookies count.
describe('the old token login is removed', () => {
  it('a bearer token alone is not a session (401 MISSING_TOKEN)', async () => {
    const player = await createTestPlayer();
    const accessToken = player.cookie.replace('qc_access=', '');
    const res = await supertest(app).get('/me').set('Authorization', `Bearer ${accessToken}`);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('MISSING_TOKEN');
  });

  it('a bearer header next to the cookie is ignored (no MULTIPLE_CREDENTIALS)', async () => {
    const player = await createTestPlayer();
    const res = await supertest(app)
      .get('/me')
      .set('Authorization', 'Bearer x.y.z')
      .set('Cookie', player.cookie);
    expect(res.status).toBe(200);
  });

  it('the X-QuickChess-Client header changes nothing: cookies, no tokens, no BAD_CLIENT', async () => {
    const signup = await supertest(app)
      .post('/auth/signup')
      .set('Origin', TEST_ORIGIN)
      .set('X-QuickChess-Client', 'android/1.9.0')
      .send(alice);
    expect(signup.status).toBe(201);
    expect(signup.body.tokens).toBeUndefined();
    expect(signup.headers['set-cookie']).toBeDefined();

    // A value the old code refused with 400 BAD_CLIENT, and a version below the minimum: the
    // version comes from the User-Agent only.
    for (const value of ['ios/1.0', 'android/1.0.0']) {
      const res = await supertest(app).get('/app/version').set('X-QuickChess-Client', value);
      expect(res.status).toBe(200);
    }
    const player = await createTestPlayer();
    const me = await supertest(app)
      .get('/me')
      .set('X-QuickChess-Client', 'android/1.0.0')
      .set('Cookie', player.cookie);
    expect(me.status).toBe(200);
  });

  it('POST /ws-tickets no longer exists (404)', async () => {
    const player = await createTestPlayer();
    const res = await supertest(app)
      .post('/ws-tickets')
      .set('Origin', TEST_ORIGIN)
      .set('Cookie', player.cookie)
      .send({ gameId: 'abcdefghijkl' });
    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('ROUTE_NOT_FOUND');
  });

  it('refresh and logout read the cookie only; a refresh token in the body is ignored', async () => {
    const signup = await supertest(app).post('/auth/signup').set('Origin', TEST_ORIGIN).send(alice);
    const cookies = ([] as string[]).concat(signup.headers['set-cookie'] ?? []);
    const refreshCookie = cookies.find((c) => c.startsWith('qc_refresh='))?.split(';')[0] ?? '';
    expect(refreshCookie).not.toBe('');
    const refreshToken = refreshCookie.replace('qc_refresh=', '');

    const refresh = await supertest(app)
      .post('/auth/refresh')
      .set('Origin', TEST_ORIGIN)
      .send({ refreshToken });
    expect(refresh.status).toBe(401);
    expect(refresh.body.error.code).toBe('MISSING_TOKEN');

    // Logout with the token in the body: 204, but this device's session is not ended…
    const logout = await supertest(app)
      .post('/auth/logout')
      .set('Origin', TEST_ORIGIN)
      .send({ refreshToken });
    expect(logout.status).toBe(204);

    // …so the cookie still renews it.
    const renewed = await supertest(app)
      .post('/auth/refresh')
      .set('Origin', TEST_ORIGIN)
      .set('Cookie', refreshCookie);
    expect(renewed.status).toBe(204);
  });
});
