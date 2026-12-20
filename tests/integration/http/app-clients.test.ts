/**
 * The mobile apps (GitHub issue #99): token login (X-QuickChess-Client), bearer auth, CORS for
 * the app's https://localhost page, and WebSocket tickets (POST /ws-tickets).
 */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import supertest from 'supertest';
import { createApp } from '../../../src/app.js';
import { createAccessToken } from '../../../src/lib/auth/tokens.js';
import { clearGames } from '../../../src/services/games.service.js';
import { MAX_TICKETS_PER_PLAYER, clearTickets } from '../../../src/services/ws-tickets.service.js';
import { clearUsers } from '../../support/memory-repositories.js';
import { createTestPlayer } from '../../support/players.js';
import { TEST_ORIGIN } from '../../support/request.js';

jest.setTimeout(20_000);

const app = createApp();
const APP_ORIGIN = 'https://localhost';
const CLIENT = 'android/2.0.0';

beforeEach(() => {
  clearUsers();
  clearGames();
  clearTickets();
});

/** A request as the Android app sends it: its origin, its client header, no cookies. */
function fromApp(method: 'get' | 'post' | 'delete', url: string) {
  return supertest(app)[method](url).set('Origin', APP_ORIGIN).set('X-QuickChess-Client', CLIENT);
}

const alice = { username: 'alice_app', email: 'alice.app@example.com', password: 'correct horse' };

async function bearerOf(name?: string) {
  const player = await createTestPlayer(name);
  const token = player.cookie.replace('qc_access=', '');
  return { player, auth: `Bearer ${token}` };
}

describe('token login for apps', () => {
  it('signup and login answer with tokens in the body and set no cookie', async () => {
    const signup = await fromApp('post', '/auth/signup').send(alice);
    expect(signup.status).toBe(201);
    expect(signup.headers['set-cookie']).toBeUndefined();
    expect(signup.body).toEqual({
      user: {
        username: 'alice_app',
        email: 'alice.app@example.com',
        createdAt: expect.any(String),
      },
      tokens: {
        accessToken: expect.stringMatching(/^[\w-]+\.[\w-]+\.[\w-]+$/),
        refreshToken: expect.stringMatching(/^[\w-]+\.[\w-]+\.[\w-]+$/),
        accessTokenExpiresAt: expect.any(String),
      },
    });

    const login = await fromApp('post', '/auth/login').send({
      login: 'alice_app',
      password: alice.password,
    });
    expect(login.status).toBe(200);
    expect(login.headers['set-cookie']).toBeUndefined();
    expect(login.body.tokens.accessToken).toBeDefined();

    // The access token works as a bearer token.
    const me = await fromApp('get', '/me').set(
      'Authorization',
      `Bearer ${login.body.tokens.accessToken}`,
    );
    expect(me.status).toBe(200);
    expect(me.body.user.username).toBe('alice_app');
  });

  it('refresh takes the refresh token in the body, rotates it, and the old one stops working', async () => {
    const { tokens } = (await fromApp('post', '/auth/signup').send(alice)).body;

    const renewed = await fromApp('post', '/auth/refresh').send({
      refreshToken: tokens.refreshToken,
    });
    expect(renewed.status).toBe(200);
    expect(renewed.headers['set-cookie']).toBeUndefined();
    expect(renewed.body.tokens.refreshToken).not.toBe(tokens.refreshToken);

    const again = await fromApp('post', '/auth/refresh').send({
      refreshToken: tokens.refreshToken,
    });
    expect(again.status).toBe(401);
    expect(again.body.error.code).toBe('INVALID_TOKEN');
  });

  it('refresh and logout without a well-formed refresh token → 400', async () => {
    expect((await fromApp('post', '/auth/refresh').send({})).status).toBe(400);
    expect((await fromApp('post', '/auth/logout').send({ refreshToken: 'nope' })).status).toBe(400);
  });

  it('logout with the refresh token ends the login', async () => {
    const { tokens } = (await fromApp('post', '/auth/signup').send(alice)).body;

    const logout = await fromApp('post', '/auth/logout').send({
      refreshToken: tokens.refreshToken,
    });
    expect(logout.status).toBe(204);
    expect(logout.headers['set-cookie']).toBeUndefined();

    const refresh = await fromApp('post', '/auth/refresh').send({
      refreshToken: tokens.refreshToken,
    });
    expect(refresh.status).toBe(401);
  });

  it('an unknown client header → 400 BAD_CLIENT', async () => {
    const res = await supertest(app)
      .post('/auth/login')
      .set('Origin', APP_ORIGIN)
      .set('X-QuickChess-Client', 'ios/1.0')
      .send({ login: 'x_user', password: 'y' });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('BAD_CLIENT');
  });

  it('websites still get cookies and no tokens in the body', async () => {
    const res = await supertest(app).post('/auth/signup').set('Origin', TEST_ORIGIN).send(alice);
    expect(res.status).toBe(201);
    expect(res.body.tokens).toBeUndefined();
    expect(res.headers['set-cookie']).toBeDefined();
  });
});

describe('bearer auth (requirePlayer)', () => {
  it('a valid bearer token works on protected routes, from the app without an allowed Origin check', async () => {
    const { auth } = await bearerOf();
    const res = await fromApp('post', '/games').set('Authorization', auth).send({ color: 'white' });
    expect(res.status).toBe(201);
  });

  it('an expired bearer token → 401 TOKEN_EXPIRED (renew), a fake one → 401 INVALID_TOKEN', async () => {
    const { player } = await bearerOf();
    const now = Date.now();
    const spy = jest.spyOn(Date, 'now').mockReturnValue(now - 16 * 60_000);
    const old = await createAccessToken({ userId: player.playerId, username: player.name });
    spy.mockRestore();

    const expired = await fromApp('get', '/me').set('Authorization', `Bearer ${old}`);
    expect(expired.status).toBe(401);
    expect(expired.body.error.code).toBe('TOKEN_EXPIRED');

    const fake = await fromApp('get', '/me').set('Authorization', `Bearer ${old.slice(0, -4)}AAAA`);
    expect(fake.status).toBe(401);
    expect(fake.body.error.code).toBe('INVALID_TOKEN');
  });

  it('a malformed Authorization header → 400 BAD_AUTHORIZATION', async () => {
    const res = await fromApp('get', '/me').set('Authorization', 'Basic abc');
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('BAD_AUTHORIZATION');
  });

  it('both a cookie and a bearer token → 400 MULTIPLE_CREDENTIALS', async () => {
    const { player, auth } = await bearerOf();
    const res = await supertest(app)
      .get('/me')
      .set('Origin', TEST_ORIGIN)
      .set('Cookie', player.cookie)
      .set('Authorization', auth);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('MULTIPLE_CREDENTIALS');
  });
});

describe('CSRF and CORS for the app origin', () => {
  it('a change from the app origin WITH a cookie and no client header is still refused (403)', async () => {
    const { player } = await bearerOf();
    const res = await supertest(app)
      .post('/games')
      .set('Origin', APP_ORIGIN)
      .set('Cookie', player.cookie)
      .send({ color: 'white' });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN_ORIGIN');
  });

  it('the client header does not lift the origin check when cookies are sent', async () => {
    const { player } = await bearerOf();
    const res = await supertest(app)
      .post('/games')
      .set('Origin', 'https://evil.example')
      .set('X-QuickChess-Client', CLIENT)
      .set('Cookie', player.cookie)
      .send({ color: 'white' });
    expect(res.status).toBe(403);
  });

  it('preflight: the app origin is allowed WITHOUT credentials; the website WITH them', async () => {
    const appPreflight = await supertest(app)
      .options('/games')
      .set('Origin', APP_ORIGIN)
      .set('Access-Control-Request-Method', 'POST')
      .set('Access-Control-Request-Headers', 'authorization,content-type,x-quickchess-client');
    expect(appPreflight.headers['access-control-allow-origin']).toBe(APP_ORIGIN);
    expect(appPreflight.headers['access-control-allow-credentials']).toBeUndefined();

    const sitePreflight = await supertest(app)
      .options('/games')
      .set('Origin', TEST_ORIGIN)
      .set('Access-Control-Request-Method', 'POST');
    expect(sitePreflight.headers['access-control-allow-origin']).toBe(TEST_ORIGIN);
    expect(sitePreflight.headers['access-control-allow-credentials']).toBe('true');
    // Browsers may reuse the answer for 10 minutes (custom headers need a preflight, #106).
    expect(appPreflight.headers['access-control-max-age']).toBe('600');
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
});

describe('POST /ws-tickets', () => {
  async function gameOf(auth: string): Promise<string> {
    return (await fromApp('post', '/games').set('Authorization', auth).send({ color: 'white' }))
      .body.gameId;
  }

  it('gives a 128-bit ticket valid for 30 s to a player of the game', async () => {
    const { auth } = await bearerOf();
    const gameId = await gameOf(auth);
    const before = Date.now();

    const res = await fromApp('post', '/ws-tickets').set('Authorization', auth).send({ gameId });
    expect(res.status).toBe(201);
    expect(res.body.ticket).toMatch(/^[0-9a-f]{32}$/);
    const expiresAt = new Date(res.body.expiresAt).getTime();
    expect(expiresAt - before).toBeGreaterThanOrEqual(29_000);
    expect(expiresAt - before).toBeLessThanOrEqual(31_000);
  });

  it('logged out → 401; not a player → 403; unknown game → 404; bad id → 400', async () => {
    const owner = await bearerOf();
    const stranger = await bearerOf();
    const gameId = await gameOf(owner.auth);

    expect((await fromApp('post', '/ws-tickets').send({ gameId })).status).toBe(401);
    const notPlayer = await fromApp('post', '/ws-tickets')
      .set('Authorization', stranger.auth)
      .send({ gameId });
    expect(notPlayer.status).toBe(403);
    expect(notPlayer.body.error.code).toBe('NOT_A_PLAYER');
    const unknown = await fromApp('post', '/ws-tickets')
      .set('Authorization', owner.auth)
      .send({ gameId: 'ABCDEFGH' });
    expect(unknown.status).toBe(404);
    const bad = await fromApp('post', '/ws-tickets')
      .set('Authorization', owner.auth)
      .send({ gameId: '../x' });
    expect(bad.status).toBe(400);
  });

  it(`more than ${MAX_TICKETS_PER_PLAYER} unused tickets → 429 RATE_LIMITED`, async () => {
    const { auth } = await bearerOf();
    const gameId = await gameOf(auth);
    for (let i = 0; i < MAX_TICKETS_PER_PLAYER; i++) {
      expect(
        (await fromApp('post', '/ws-tickets').set('Authorization', auth).send({ gameId })).status,
      ).toBe(201);
    }
    const res = await fromApp('post', '/ws-tickets').set('Authorization', auth).send({ gameId });
    expect(res.status).toBe(429);
    expect(res.body.error.code).toBe('RATE_LIMITED');
  });
});
