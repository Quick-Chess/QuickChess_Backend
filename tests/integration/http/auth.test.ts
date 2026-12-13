/**
 * Accounts: POST /auth/signup, POST /auth/login, GET /me, and playing with the session cookie
 * (requirePlayer), including GET /me/games.
 *
 * Accounts are kept in memory in tests (tests/support/memory-repositories.ts).
 * bcrypt is slow on purpose (~0.2 s per hash), so these tests sign up as few users as possible.
 */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { Response } from 'supertest';
import { request } from '../../support/request.js';
import { createApp } from '../../../src/app.js';
import { createAccessToken } from '../../../src/lib/auth/tokens.js';
import { getUsersRepository } from '../../../src/repositories/users.repository.js';
import { clearUsers } from '../../support/memory-repositories.js';
import { createTestPlayer } from '../../support/players.js';
import { clearGames } from '../../../src/services/games.service.js';

jest.setTimeout(20_000);

const app = createApp();

beforeEach(() => {
  clearUsers();
  clearGames();
});

const alice = { username: 'Alice_1', email: 'Alice@Example.com', password: 'correct horse' };

function signup(body: object) {
  return request(app).post('/auth/signup').send(body);
}
function login(body: object) {
  return request(app).post('/auth/login').send(body);
}

/** The session cookies a response set, as a browser would send them back. */
function sessionCookie(res: Response): string {
  const setCookie = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
  return setCookie
    .map((cookie) => cookie.split(';')[0]!)
    .filter((pair) => !pair.endsWith('='))
    .join('; ');
}

describe('POST /auth/signup', () => {
  it('creates the account (lowercased), returns the user and sets the session cookies', async () => {
    const res = await signup(alice);

    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      user: { username: 'alice_1', email: 'alice@example.com', createdAt: expect.any(String) },
    });
    expect(sessionCookie(res)).toMatch(/^qc_access=[\w-]+\.[\w-]+\.[\w-]+; qc_refresh=/);
  });

  it('never returns or stores the password', async () => {
    const res = await signup(alice);

    expect(JSON.stringify(res.body)).not.toMatch(/password/i);
    const stored = await getUsersRepository().findUserByUsername('alice_1');
    expect(stored?.passwordHash).toMatch(/^\$2[aby]\$12\$/); // a bcrypt hash, cost 12
    expect(JSON.stringify(stored)).not.toContain(alice.password);
  });

  it('username or email already used (any case) → 409', async () => {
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
    ['bad email', { email: 'not-an-email' }, 'email'],
    ['password too short', { password: 'short' }, 'password'],
  ])('%s → 400 with the field named', async (_case, change, path) => {
    const res = await signup({ ...alice, ...change });

    expect(res.status).toBe(400);
    expect(res.body.error.details).toEqual([expect.objectContaining({ path })]);
  });
});

describe('POST /auth/login', () => {
  beforeEach(async () => {
    await signup(alice);
  });

  it.each([
    ['username', 'alice_1'],
    ['email', 'alice@example.com'],
    ['any case, extra spaces', '  ALICE@example.COM '],
  ])('works with the %s', async (_case, value) => {
    const res = await login({ login: value, password: alice.password });

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ user: { username: 'alice_1' } });
    expect(sessionCookie(res)).toContain('qc_access=');
  });

  it('wrong password and unknown user get the same 401', async () => {
    const wrongPassword = await login({ login: 'alice_1', password: 'wrong password' });
    const unknownUser = await login({ login: 'nobody', password: alice.password });

    for (const res of [wrongPassword, unknownUser]) {
      expect(res.status).toBe(401);
      expect(res.body.error).toMatchObject({
        code: 'INVALID_CREDENTIALS',
        message: 'Invalid login or password',
      });
    }
  });

  it('empty fields → 400', async () => {
    const res = await login({ login: '', password: '' });

    expect(res.status).toBe(400);
  });
});

describe('GET /me', () => {
  it('returns the account the session cookie belongs to', async () => {
    const signedUp = await signup(alice);

    const res = await request(app).get('/me').set('Cookie', sessionCookie(signedUp));

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ user: signedUp.body.user });
  });

  it('a changed access token → 401 TOKEN_EXPIRED while a refresh token is there, else INVALID_TOKEN', async () => {
    const player = await createTestPlayer();
    const changed = `${player.cookie.slice(0, -2)}xx`;

    const withRefresh = await request(app).get('/me').set('Cookie', `${changed}; qc_refresh=x`);
    const alone = await request(app).get('/me').set('Cookie', changed);

    expect(withRefresh.status).toBe(401);
    expect(withRefresh.body.error.code).toBe('TOKEN_EXPIRED');
    expect(alone.status).toBe(401);
    expect(alone.body.error.code).toBe('INVALID_TOKEN');
  });

  it('a valid token for an account that no longer exists → 401', async () => {
    const token = await createAccessToken({ userId: 'gone', username: 'gone' });

    const res = await request(app).get('/me').set('Cookie', `qc_access=${token}`);

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_TOKEN');
  });

  it('no cookie → 401 MISSING_TOKEN', async () => {
    const res = await request(app).get('/me');

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('MISSING_TOKEN');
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
