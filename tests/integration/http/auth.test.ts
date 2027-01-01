/**
 * Accounts and sessions over HTTP since GitHub issue #131: every session is a better-auth session.
 *
 *   /api/auth/*          better-auth's routes, the only way to sign up, in and out (the old /auth/*
 *                        wrappers were removed in #161); no session token or ids in their answers
 *   GET /me, /me/game    a route behind requirePlayer
 *
 * better-auth runs on its in-memory adapter (tests/support/test-auth.ts). bcrypt is slow on
 * purpose (~0.2 s per hash), so these tests sign up as few users as possible; createTestPlayer
 * makes a session without it. Verifying the email (#18) has its own file, email-verification.test.ts;
 * here markEmailVerified stands in for it.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { Response } from 'supertest';
import { request } from '../../support/request.js';
import { takeSeat } from '../../support/join.js';
import { createApp } from '../../../src/app.js';
import { getAuth } from '../../../src/auth/auth.js';
import { createTestPlayer } from '../../support/players.js';
import {
  authStore,
  clearUsers,
  markEmailVerified,
  storedSessions,
  testAuth,
} from '../../support/test-auth.js';
import { DAY_MS, MINUTE_MS, moveClockBy } from '../../support/clock.js';
import { gameManager } from '../../../src/services/game-manager.js';

jest.setTimeout(20_000);

const app = createApp();

beforeEach(() => {
  clearUsers();
  gameManager.clear();
});

afterEach(() => {
  jest.useRealTimers();
  jest.restoreAllMocks();
});

const alice = { username: 'Alice_1', email: 'Alice@Example.com', password: 'correct horse' };

/** better-auth requires a name; the backend sets it to the username (auth.ts). */
function signUp(body: object) {
  return request(app)
    .post('/api/auth/sign-up/email')
    .send({ name: 'x', ...body });
}
function signIn(path: 'username' | 'email', body: object) {
  return request(app).post(`/api/auth/sign-in/${path}`).send(body);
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

describe('POST /api/auth/sign-up/email', () => {
  it('creates the account (lowercased) and returns the user, with no session yet (#18)', async () => {
    const res = await signUp(alice);

    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({
      username: 'alice_1',
      email: 'alice@example.com',
      emailVerified: false,
    });
    expect(sessionCookie(res)).toBe('');
    expect(storedSessions()).toEqual([]);
  });

  it('never returns the password; stores only a bcrypt hash', async () => {
    const res = await signUp(alice);

    expect(JSON.stringify(res.body)).not.toMatch(/password/i);
    const [account] = authStore.account;
    expect(account).toMatchObject({ providerId: 'credential' });
    expect(account!.password).toMatch(/^\$2[aby]\$12\$/); // bcrypt, cost 12
    expect(JSON.stringify(authStore)).not.toContain(alice.password);
  });

  it("a username or email already used (any case) → better-auth's 400 / 422", async () => {
    await signUp(alice);

    const sameName = await signUp({ ...alice, username: 'ALICE_1', email: 'other@example.com' });
    const sameEmail = await signUp({ ...alice, username: 'someone', email: 'ALICE@example.com' });

    expect(sameName.status).toBe(400);
    expect(sameName.body.code).toBe('USERNAME_IS_ALREADY_TAKEN');
    expect(sameEmail.status).toBe(422);
    expect(sameEmail.body.code).toBe('USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL');
    expect(authStore.user).toHaveLength(1);
  });

  it.each([
    ['username too short', { username: 'ab' }, 'username'],
    ['username that is an email', { username: 'bob@example.com' }, 'username'],
    ['reserved username', { username: 'admin' }, 'username'],
    ['bad email', { email: 'not-an-email' }, 'email'],
    ['password too short', { password: 'short' }, 'password'],
  ])('%s → 400 VALIDATION_ERROR with the field named', async (_case, change, path) => {
    const res = await signUp({ ...alice, ...change });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(res.body.details).toEqual([expect.objectContaining({ path })]);
    expect(authStore.user).toHaveLength(0);
  });
});

describe('POST /api/auth/sign-in/username and /sign-in/email', () => {
  beforeEach(async () => {
    await signUp(alice);
    await markEmailVerified('alice@example.com');
  });

  it('sets the session cookies: 7 days, out of reach of page code and other sites', async () => {
    const res = await signIn('username', { username: 'alice_1', password: alice.password });

    expect(sessionCookie(res)).toMatch(/^qc\.session_token=[^;]+; qc\.session_data=/);
    const tokenCookie = setCookies(res).find((cookie) => cookie.startsWith('qc.session_token='))!;
    expect(tokenCookie).toMatch(/Max-Age=604800/); // 7 days
    expect(tokenCookie).toMatch(/HttpOnly/);
    expect(tokenCookie).toMatch(/Secure/);
    expect(tokenCookie).toMatch(/SameSite=Lax/);
    expect(tokenCookie).toMatch(/Path=\//);
  });

  it.each([
    ['username', 'username', { username: 'alice_1' }],
    ['username in another case', 'username', { username: 'ALICE_1' }],
    ['email', 'email', { email: 'alice@example.com' }],
    ['email in another case', 'email', { email: 'ALICE@example.COM' }],
  ] as const)('works with the %s', async (_case, path, fields) => {
    const res = await signIn(path, { ...fields, password: alice.password });

    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ username: 'alice_1', email: 'alice@example.com' });
    expect(sessionCookie(res)).toContain('qc.session_token=');
  });

  it('a wrong password and an unknown user get the same 401, and no cookie', async () => {
    const responses = [
      [await signIn('username', { username: 'alice_1', password: 'wrong password' }), 'USERNAME'],
      [await signIn('username', { username: 'nobody', password: alice.password }), 'USERNAME'],
      [await signIn('email', { email: 'alice@example.com', password: 'wrong' }), 'EMAIL'],
      [await signIn('email', { email: 'nobody@example.com', password: alice.password }), 'EMAIL'],
    ] as const;

    for (const [res, kind] of responses) {
      expect(res.status).toBe(401);
      expect(res.body.code).toBe(`INVALID_${kind}_OR_PASSWORD`);
      expect(setCookies(res)).toEqual([]);
    }
  });

  // PR #163 review: a username may contain "@" without being an email address.
  it('a username with "@" (not an email address) signs in by username', async () => {
    await signUp({ username: 'dan@1', email: 'dan@example.com', password: alice.password });
    await markEmailVerified('dan@example.com');

    const res = await signIn('username', { username: 'dan@1', password: alice.password });

    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ username: 'dan@1', email: 'dan@example.com' });
  });
});

describe('POST /api/auth/sign-out', () => {
  it("ends the account's session (its only one: one device per account) and removes its cookies", async () => {
    const device1 = await createTestPlayer('alice');
    expect(storedSessions()).toHaveLength(1);

    const res = await request(app).post('/api/auth/sign-out').set('Cookie', device1.cookie);

    expect(res.status).toBe(200);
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
});

describe('the old /auth/* URLs (removed in GitHub issue #161)', () => {
  it.each(['/auth/signup', '/auth/login', '/auth/refresh', '/auth/logout'])(
    'POST %s → 404 ROUTE_NOT_FOUND',
    async (path) => {
      const res = await request(app).post(path).send({});

      expect(res.status).toBe(404);
      expect(res.body.error.code).toBe('ROUTE_NOT_FOUND');
    },
  );
});

describe('/api/auth (better-auth): no session token or ids in the answers', () => {
  const bob = { username: 'bob', email: 'bob@example.com', password: 'correct horse' };

  it('sign-up, sign-in by username and by email: { user } without id, no token', async () => {
    const signedUp = await request(app).post('/api/auth/sign-up/email').send(bob);
    await markEmailVerified(bob.email);
    const signIns = [
      await request(app)
        .post('/api/auth/sign-in/username')
        .send({ username: 'bob', password: bob.password }),
      await request(app)
        .post('/api/auth/sign-in/email')
        .send({ email: 'bob@example.com', password: bob.password }),
    ];

    for (const res of [signedUp, ...signIns]) {
      expect(res.status).toBe(200);
      expect(res.body).not.toHaveProperty('token');
      expect(res.body.user).toMatchObject({ username: 'bob', email: 'bob@example.com' });
      expect(res.body.user).not.toHaveProperty('id');
      expect(JSON.stringify(res.body)).not.toContain(authStore.user[0]!.id as string);
    }
    for (const res of signIns) {
      expect(sessionCookie(res)).toMatch(/^qc\.session_token=[^;]+; qc\.session_data=/);
    }
    // The cookie of a better-auth sign-in works on the app's routes.
    const me = await request(app).get('/me').set('Cookie', sessionCookie(signIns[1]!));
    expect(me.body).toEqual({ user: expect.objectContaining({ username: 'bob' }) });
  });

  it('sign-up refuses a reserved username', async () => {
    const res = await request(app)
      .post('/api/auth/sign-up/email')
      .send({ ...bob, username: 'admin' });

    expect(res.status).toBe(400);
    expect(res.body).toEqual({
      code: 'VALIDATION_ERROR',
      message: 'This username is reserved',
      // The field, so the sign-up page shows it there (GitHub issue #172).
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
    const player = await createTestPlayer('alice');

    const res = await request(app).get('/me').set('Cookie', player.cookie);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      user: {
        username: 'alice',
        email: 'alice@example.com',
        emailVerified: true,
        createdAt: expect.any(String),
      },
    });
  });

  it.each([
    ['no cookie', ''],
    ['a changed session cookie', 'CHANGED'],
    ['an unknown session', 'qc.session_token=unknown.signature'],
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

describe('GET /me/game (one game at most, #175)', () => {
  it('your game, waiting then being played, with your colour and the opponent (a name only)', async () => {
    const [alice, bob] = [await createTestPlayer('alice'), await createTestPlayer('bob')];
    const created = await request(app)
      .post('/games')
      .set('Cookie', alice.cookie)
      .send({ color: 'black' });

    const waiting = await request(app).get('/me/game').set('Cookie', alice.cookie);
    expect(waiting.status).toBe(200);
    expect(waiting.body).toEqual({
      gameId: created.body.gameId,
      status: 'waiting',
      yourColor: 'black',
      opponent: null,
      movesPlayed: 0,
      bot: null,
      takebacks: 0,
      matchmaking: false,
      createdAt: expect.any(String),
    });

    takeSeat(created.body.gameId, bob);
    const aliceGame = await request(app).get('/me/game').set('Cookie', alice.cookie);
    const bobGame = await request(app).get('/me/game').set('Cookie', bob.cookie);
    expect(aliceGame.body).toMatchObject({
      gameId: created.body.gameId,
      status: 'active',
      yourColor: 'black',
      opponent: { name: 'bob' },
    });
    expect(bobGame.body).toMatchObject({ yourColor: 'white', opponent: { name: 'alice' } });
  });

  it('no game → 200 null', async () => {
    const player = await createTestPlayer();

    const res = await request(app).get('/me/game').set('Cookie', player.cookie);

    expect(res.status).toBe(200);
    expect(res.text).toBe('null');
  });

  it('requires a login; the old list route /me/games is gone', async () => {
    expect((await request(app).get('/me/game')).status).toBe(401);

    const player = await createTestPlayer();
    const old = await request(app).get('/me/games').set('Cookie', player.cookie);
    expect(old.status).toBe(404);
    expect(old.body.error.code).toBe('ROUTE_NOT_FOUND');
  });
});
