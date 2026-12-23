/**
 * Accounts and sessions over HTTP since GitHub issue #131: every session is a better-auth session.
 *
 *   /auth/signup, /auth/login, /auth/logout, /auth/refresh   the temporary wrappers (until #161):
 *                                                             the old bodies and error codes
 *   /api/auth/*                                               better-auth's own routes, without the
 *                                                             session token or ids in their answers
 *   GET /me, /me/games                                        a route behind requirePlayer
 *
 * better-auth runs on its in-memory adapter (tests/support/test-auth.ts). bcrypt is slow on
 * purpose (~0.2 s per hash), so these tests sign up as few users as possible; createTestPlayer
 * makes a session without it.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { APIError } from 'better-auth/api';
import type { Response } from 'supertest';
import { request } from '../../support/request.js';
import { createApp } from '../../../src/app.js';
import { getAuth } from '../../../src/auth/auth.js';
import { createTestPlayer } from '../../support/players.js';
import { authStore, clearUsers, storedSessions, testAuth } from '../../support/test-auth.js';
import { DAY_MS, MINUTE_MS, moveClockBy } from '../../support/clock.js';
import { clearGames } from '../../../src/services/games.service.js';

jest.setTimeout(20_000);

const app = createApp();

beforeEach(() => {
  clearUsers();
  clearGames();
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const alice = { username: 'Alice_1', email: 'Alice@Example.com', password: 'correct horse' };

function signup(body: object) {
  return request(app).post('/auth/signup').send(body);
}
function login(body: object) {
  return request(app).post('/auth/login').send(body);
}

/** The Set-Cookie headers of a response. */
function setCookies(res: Response): string[] {
  return ([] as string[]).concat(res.headers['set-cookie'] ?? []);
}

/** The session cookies a response set, as a browser would send them back. */
function sessionCookie(res: Response): string {
  return setCookies(res)
    .map((cookie) => cookie.split(';')[0]!)
    .filter((pair) => !pair.endsWith('='))
    .join('; ');
}

/** Only the session token cookie (no 5-minute cache cookie): every request reads the session. */
function tokenOnly(cookie: string): string {
  return cookie
    .split('; ')
    .filter((pair) => pair.startsWith('qc.session_token='))
    .join('; ');
}

describe('POST /auth/signup (temporary wrapper)', () => {
  it('creates the account (lowercased), returns the user and sets the session cookies', async () => {
    const res = await signup(alice);

    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      user: { username: 'alice_1', email: 'alice@example.com', createdAt: expect.any(String) },
    });
    expect(sessionCookie(res)).toMatch(/^qc\.session_token=[^;]+; qc\.session_data=/);
    const tokenCookie = setCookies(res).find((cookie) => cookie.startsWith('qc.session_token='))!;
    expect(tokenCookie).toMatch(/Max-Age=604800/); // 7 days
    expect(tokenCookie).toMatch(/HttpOnly/);
    expect(tokenCookie).toMatch(/Secure/);
    expect(tokenCookie).toMatch(/SameSite=Lax/);
    expect(tokenCookie).toMatch(/Path=\//);
  });

  it('never returns the password, the token or an id; stores only a bcrypt hash', async () => {
    const res = await signup(alice);

    expect(JSON.stringify(res.body)).not.toMatch(/password|token|"id"/i);
    const [account] = authStore.account;
    expect(account).toMatchObject({ providerId: 'credential' });
    expect(account!.password).toMatch(/^\$2[aby]\$12\$/); // bcrypt, cost 12
    expect(JSON.stringify(authStore)).not.toContain(alice.password);
  });

  it('username or email already used (any case) → 409 USERNAME_TAKEN / EMAIL_TAKEN', async () => {
    await signup(alice);

    const sameName = await signup({ ...alice, username: 'ALICE_1', email: 'other@example.com' });
    const sameEmail = await signup({ ...alice, username: 'someone', email: 'ALICE@example.com' });

    expect(sameName.status).toBe(409);
    expect(sameName.body.error.code).toBe('USERNAME_TAKEN');
    expect(sameEmail.status).toBe(409);
    expect(sameEmail.body.error.code).toBe('EMAIL_TAKEN');
  });

  it.each([
    ['username too short', { username: 'ab' }, 'username'],
    ['username that is an email', { username: 'bob@example.com' }, 'username'],
    ['reserved username', { username: 'admin' }, 'username'],
    ['bad email', { email: 'not-an-email' }, 'email'],
    ['password too short', { password: 'short' }, 'password'],
  ])('%s → 400 with the field named', async (_case, change, path) => {
    const res = await signup({ ...alice, ...change });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(res.body.error.details).toEqual([expect.objectContaining({ path })]);
    expect(authStore.user).toHaveLength(0);
  });

  it('an unexpected better-auth error → 500 without its message', async () => {
    jest
      .spyOn(getAuth().api, 'signUpEmail')
      .mockRejectedValue(new APIError('BAD_REQUEST', { code: 'SOMETHING_ELSE', message: 'inner' }));

    const res = await signup(alice);

    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('inner');
  });
});

describe('POST /auth/login (temporary wrapper)', () => {
  beforeEach(async () => {
    await signup(alice);
  });

  it.each([
    ['username', 'alice_1'],
    ['email', 'alice@example.com'],
    ['any case, extra spaces', '  ALICE@example.COM '],
    ['username in another case', 'ALICE_1'],
  ])('works with the %s', async (_case, value) => {
    const res = await login({ login: value, password: alice.password });

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      user: { username: 'alice_1', email: 'alice@example.com', createdAt: expect.any(String) },
    });
    expect(sessionCookie(res)).toContain('qc.session_token=');
  });

  it('one device per account: each login ends the earlier session, which is then told why', async () => {
    const first = await login({ login: 'alice_1', password: alice.password });
    const second = await login({ login: 'alice@example.com', password: alice.password });

    expect(storedSessions()).toHaveLength(1); // the sign-up's and the first login's are gone
    // The first device (its session cookie; its 5-minute cache cookie aside, see auth.ts SESSION).
    const old = await request(app)
      .get('/me')
      .set('Cookie', tokenOnly(sessionCookie(first)));
    expect(old.status).toBe(401);
    expect(old.body.error).toMatchObject({
      code: 'SIGNED_IN_ELSEWHERE',
      message: 'Signed in on another device',
    });
    expect((await request(app).get('/me').set('Cookie', sessionCookie(second))).status).toBe(200);
  });

  it('wrong password, unknown username and unknown email get the same 401', async () => {
    const responses = [
      await login({ login: 'alice_1', password: 'wrong password' }),
      await login({ login: 'nobody', password: alice.password }),
      await login({ login: 'nobody@example.com', password: alice.password }),
    ];

    for (const res of responses) {
      expect(res.status).toBe(401);
      expect(res.body.error).toMatchObject({
        code: 'INVALID_CREDENTIALS',
        message: 'Invalid login or password',
      });
      expect(setCookies(res)).toEqual([]);
    }
  });

  it('an account without a better-auth password (made by the old sign-up) → 401', async () => {
    // Such accounts are deleted after the deploy (db:delete-pre-better-auth-data); until then
    // they can't sign in.
    authStore.account.length = 0;

    const res = await login({ login: 'alice_1', password: alice.password });

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('empty fields → 400', async () => {
    const res = await login({ login: '', password: '' });

    expect(res.status).toBe(400);
  });

  // PR #163 review: a username may contain "@" without being an email address.
  it('a username with "@" (not an email address) signs in by username', async () => {
    await signup({ username: 'dan@1', email: 'dan@example.com', password: alice.password });

    const res = await login({ login: 'dan@1', password: alice.password });

    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ username: 'dan@1', email: 'dan@example.com' });
  });

  // PR #163 review: better-auth refuses some logins before looking them up, with its own codes.
  it.each([
    ['too short a username (USERNAME_TOO_SHORT)', 'ab'],
    ['too long a username (USERNAME_TOO_LONG)', 'a'.repeat(31)],
  ])('%s → 401 INVALID_CREDENTIALS, not 500', async (_case, value) => {
    const res = await login({ login: value, password: alice.password });

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('any other refusal from better-auth (4xx, e.g. INVALID_EMAIL) → 401 INVALID_CREDENTIALS', async () => {
    jest
      .spyOn(getAuth().api, 'signInEmail')
      .mockRejectedValue(new APIError('BAD_REQUEST', { code: 'INVALID_EMAIL', message: 'x' }));

    const res = await login({ login: 'alice@example.com', password: alice.password });

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('a server error from better-auth (5xx) stays a 500', async () => {
    jest
      .spyOn(getAuth().api, 'signInUsername')
      .mockRejectedValue(new APIError('INTERNAL_SERVER_ERROR', { message: 'inner' }));

    const res = await login({ login: 'alice_1', password: alice.password });

    expect(res.status).toBe(500);
    expect(JSON.stringify(res.body)).not.toContain('inner');
  });
});

describe('POST /auth/refresh (temporary wrapper)', () => {
  it('always 401 MISSING_TOKEN, also with a valid session: nothing to renew', async () => {
    const player = await createTestPlayer();

    const withSession = await request(app).post('/auth/refresh').set('Cookie', player.cookie);
    const without = await request(app).post('/auth/refresh');

    for (const res of [withSession, without]) {
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('MISSING_TOKEN');
    }
    // The session itself is untouched.
    expect((await request(app).get('/me').set('Cookie', player.cookie)).status).toBe(200);
  });
});

describe('POST /auth/logout (temporary wrapper)', () => {
  it("ends the account's session (its only one: one device per account) and removes its cookies", async () => {
    const device1 = await createTestPlayer('alice');
    expect(storedSessions()).toHaveLength(1);

    const res = await request(app).post('/auth/logout').set('Cookie', device1.cookie);

    expect(res.status).toBe(204);
    expect(setCookies(res).filter((cookie) => /Max-Age=0/.test(cookie))).toEqual(
      expect.arrayContaining([
        expect.stringMatching(/^qc\.session_token=/),
        expect.stringMatching(/^qc\.session_data=/),
      ]),
    );
    expect(storedSessions()).toEqual([]);
    const after = await request(app).get('/me').set('Cookie', device1.cookie);
    expect(after.status).toBe(401);
    expect(after.body.error.code).toBe('MISSING_TOKEN');
  });

  it('without a session (or twice) → still 204', async () => {
    const player = await createTestPlayer();

    expect((await request(app).post('/auth/logout')).status).toBe(204);
    expect((await request(app).post('/auth/logout').set('Cookie', player.cookie)).status).toBe(204);
    expect((await request(app).post('/auth/logout').set('Cookie', player.cookie)).status).toBe(204);
  });

  // PR #163 review: e.g. the database can't be reached. Without this the cache cookie would keep
  // the browser signed in for 5 minutes, and the session cookie would work again later.
  it('when ending the session fails: still 204, and both cookies are expired', async () => {
    const player = await createTestPlayer();
    jest.spyOn(getAuth().api, 'signOut').mockRejectedValue(new Error('database unreachable'));

    const res = await request(app).post('/auth/logout').set('Cookie', player.cookie);

    expect(res.status).toBe(204);
    const expired = setCookies(res).filter((cookie) => /Expires=Thu, 01 Jan 1970/.test(cookie));
    expect(expired).toEqual([
      expect.stringMatching(/^qc\.session_token=;.*Path=\/.*HttpOnly.*Secure.*SameSite=Lax/),
      expect.stringMatching(/^qc\.session_data=;.*Path=\/.*HttpOnly.*Secure.*SameSite=Lax/),
    ]);
    expect(storedSessions()).toHaveLength(1); // the row stays until it expires
  });
});

describe('/api/auth (better-auth): no session token or ids in the answers', () => {
  const bob = { username: 'bob', email: 'bob@example.com', password: 'correct horse' };

  it('sign-up, sign-in by username and by email: { user } without id, no token, cookies set', async () => {
    const answers = [
      await request(app).post('/api/auth/sign-up/email').send(bob),
      await request(app)
        .post('/api/auth/sign-in/username')
        .send({ username: 'bob', password: bob.password }),
      await request(app)
        .post('/api/auth/sign-in/email')
        .send({ email: 'bob@example.com', password: bob.password }),
    ];

    for (const res of answers) {
      expect(res.status).toBe(200);
      expect(res.body).not.toHaveProperty('token');
      expect(res.body.user).toMatchObject({ username: 'bob', email: 'bob@example.com' });
      expect(res.body.user).not.toHaveProperty('id');
      expect(JSON.stringify(res.body)).not.toContain(authStore.user[0]!.id as string);
      expect(sessionCookie(res)).toMatch(/^qc\.session_token=[^;]+; qc\.session_data=/);
    }
    // The cookie of a better-auth sign-in works on the app's routes.
    const me = await request(app).get('/me').set('Cookie', sessionCookie(answers[1]!));
    expect(me.body).toEqual({ user: expect.objectContaining({ username: 'bob' }) });
  });

  it('sign-up refuses a reserved username, as /auth/signup does', async () => {
    const res = await request(app)
      .post('/api/auth/sign-up/email')
      .send({ ...bob, username: 'admin' });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      code: 'VALIDATION_ERROR',
      message: 'This username is reserved',
      // The field, as /auth/signup gives it (GitHub issue #172).
      details: [{ path: 'username', message: 'This username is reserved' }],
    });
    expect(authStore.user).toHaveLength(0);
  });

  it('get-session: the session and user without the token, the session id or the user id', async () => {
    const player = await createTestPlayer('carol');

    for (const cookie of [player.cookie, tokenOnly(player.cookie)]) {
      const res = await request(app).get('/api/auth/get-session').set('Cookie', cookie);

      expect(res.status).toBe(200);
      expect(res.body.session).toEqual(expect.objectContaining({ expiresAt: expect.any(String) }));
      for (const field of ['token', 'id', 'userId'])
        expect(res.body.session).not.toHaveProperty(field);
      expect(res.body.user).toMatchObject({ username: 'carol', email: 'carol@example.com' });
      expect(res.body.user).not.toHaveProperty('id');
      expect(JSON.stringify(res.body)).not.toContain(player.playerId);
      expect(JSON.stringify(res.body)).not.toContain(player.sessionId);
    }
  });

  it('get-session from the cache cookie: still no token or ids', async () => {
    const player = await createTestPlayer('carol');
    // A fresh read sets the 5-minute cache cookie; the next request is answered from it.
    const first = await request(app)
      .get('/api/auth/get-session?disableCookieCache=true')
      .set('Cookie', player.cookie);
    const cached = `${player.cookie}; ${sessionCookie(first)}`;

    const res = await request(app).get('/api/auth/get-session').set('Cookie', cached);

    expect(res.body.user).toMatchObject({ username: 'carol' });
    expect(res.body.session).not.toHaveProperty('token');
    expect(JSON.stringify(res.body)).not.toContain(player.playerId);
  });

  it('get-session without a session → null', async () => {
    const res = await request(app).get('/api/auth/get-session');

    expect(res.status).toBe(200);
    expect(res.body).toBeNull();
  });

  it("the server's own session reads still see the ids (the hook only changes HTTP answers)", async () => {
    const player = await createTestPlayer('carol');

    const session = await getAuth().api.getSession({
      headers: new Headers({ cookie: player.cookie }),
    });

    expect(session?.user.id).toBe(player.playerId);
    expect(session?.session.id).toBe(player.sessionId);
    expect(session?.session.token).toEqual(expect.any(String));
  });
});

describe('GET /me (requirePlayer)', () => {
  it('returns the account the session cookie belongs to', async () => {
    const signedUp = await signup(alice);

    const res = await request(app).get('/me').set('Cookie', sessionCookie(signedUp));

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ user: signedUp.body.user });
  });

  it.each([
    ['no cookie', ''],
    ['a changed session cookie', 'CHANGED'],
    ['an unknown session', 'qc.session_token=unknown.signature'],
    ["the old login's cookie", 'qc_access=a.b.c; qc_refresh=d.e.f'],
  ])('%s → 401 MISSING_TOKEN', async (_case, cookie) => {
    const player = await createTestPlayer();
    const sent = cookie === 'CHANGED' ? `${player.cookie.slice(0, -3)}xyz` : cookie;

    const res = await request(app).get('/me').set('Cookie', sent);

    expect(res.status).toBe(401);
    expect(res.body.error).toMatchObject({ code: 'MISSING_TOKEN', message: 'Not logged in' });
  });

  it('a session unused for 7 days → 401 MISSING_TOKEN', async () => {
    const player = await createTestPlayer();

    moveClockBy(7 * DAY_MS + 1_000);
    const res = await request(app).get('/me').set('Cookie', player.cookie);

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('MISSING_TOKEN');
  });

  it('a session used after a day is renewed: a new cookie, and it lasts 7 more days', async () => {
    const player = await createTestPlayer();
    const before = storedSessions()[0]!.expiresAt.getTime();

    moveClockBy(DAY_MS + 1_000);
    const renewed = await request(app).get('/me').set('Cookie', player.cookie);

    expect(renewed.status).toBe(200);
    expect(sessionCookie(renewed)).toContain('qc.session_token=');
    expect(storedSessions()[0]!.expiresAt.getTime()).toBeGreaterThan(before);
    // 7 days after sign-in, but 6 after the renewal: still signed in.
    moveClockBy(6 * DAY_MS);
    expect((await request(app).get('/me').set('Cookie', player.cookie)).status).toBe(200);
  });

  it('within the first day nothing is renewed (no new cookie)', async () => {
    const player = await createTestPlayer();

    const res = await request(app).get('/me').set('Cookie', tokenOnly(player.cookie));

    expect(res.status).toBe(200);
    expect(sessionCookie(res)).not.toContain('qc.session_token=');
  });

  it('the 5-minute cache: a deleted session still passes with the cache cookie, never without', async () => {
    // The accepted trade-off (DECISIONS.md Step 80): most requests skip the database.
    const player = await createTestPlayer();
    const fresh = await request(app)
      .get('/api/auth/get-session?disableCookieCache=true')
      .set('Cookie', player.cookie);
    const withCache = `${player.cookie}; ${sessionCookie(fresh)}`;
    const context = await testAuth.$context;
    await context.internalAdapter.deleteUserSessions(player.playerId);

    expect((await request(app).get('/me').set('Cookie', withCache)).status).toBe(200);
    expect((await request(app).get('/me').set('Cookie', player.cookie)).status).toBe(401);
    moveClockBy(5 * MINUTE_MS + 1_000);
    expect((await request(app).get('/me').set('Cookie', withCache)).status).toBe(401);
  });
});

describe('GET /me/games', () => {
  it("lists the player's games, newest first, with their color and opponent", async () => {
    const [alice, bob] = [await createTestPlayer('alice'), await createTestPlayer('bob')];
    const first = await request(app)
      .post('/games')
      .set('Cookie', alice.cookie)
      .send({ color: 'black' });
    await request(app).post(`/games/${first.body.gameId}/join`).set('Cookie', bob.cookie);
    await new Promise((r) => setTimeout(r, 5)); // a later createdAt
    const second = await request(app).post('/games').set('Cookie', bob.cookie);

    const aliceGames = await request(app).get('/me/games').set('Cookie', alice.cookie);
    const bobGames = await request(app).get('/me/games').set('Cookie', bob.cookie);

    expect(aliceGames.status).toBe(200);
    expect(aliceGames.body).toEqual([
      expect.objectContaining({
        gameId: first.body.gameId,
        status: 'active',
        yourColor: 'black',
        opponent: { name: 'bob' },
        movesPlayed: 0,
      }),
    ]);
    expect(bobGames.body.map((g: { gameId: string }) => g.gameId)).toEqual([
      second.body.gameId,
      first.body.gameId,
    ]);
  });

  it('no games yet → []', async () => {
    const player = await createTestPlayer();

    const res = await request(app).get('/me/games').set('Cookie', player.cookie);

    expect(res.body).toEqual([]);
  });

  it('requires a login (and "games" is not read as a game id)', async () => {
    const res = await request(app).get('/me/games');

    expect(res.status).toBe(401);
  });
});
