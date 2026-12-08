/**
 * Accounts: POST /auth/signup, POST /auth/login, GET /me with a login token — and playing with a login
 * token (requirePlayer accepts guest and login tokens), including GET /me/games.
 *
 * Accounts are kept in memory in tests (tests/support/memory-repositories.ts).
 * bcrypt is slow on purpose (~0.2 s per hash), so these tests sign up as few users as possible.
 */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import { SignJWT } from 'jose';
import request from 'supertest';
import { createApp } from '../../../src/app.js';
import { env } from '../../../src/config/env.js';
import { findUserByUsername } from '../../../src/repositories/users.repository.js';
import { clearUsers } from '../../support/memory-repositories.js';
import { clearGames } from '../../../src/services/games.service.js';
import { clearGuests } from '../../../src/services/guests.service.js';

jest.setTimeout(20_000);

const app = createApp();

beforeEach(() => {
  clearUsers();
  clearGames();
  clearGuests();
});

const alice = { username: 'Alice_1', email: 'Alice@Example.com', password: 'correct horse' };

function signup(body: object) {
  return request(app).post('/auth/signup').send(body);
}
function login(body: object) {
  return request(app).post('/auth/login').send(body);
}
function withToken(req: request.Test, token: string) {
  return req.set('Authorization', `Bearer ${token}`);
}

describe('POST /auth/signup', () => {
  it('creates the account (lowercased) and returns the user and a login token', async () => {
    const res = await signup(alice);

    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      user: {
        id: expect.any(String),
        username: 'alice_1',
        email: 'alice@example.com',
        createdAt: expect.any(String),
      },
      token: expect.stringMatching(/^[\w-]+\.[\w-]+\.[\w-]+$/), // a JWT
    });
  });

  it('never returns or stores the password', async () => {
    const res = await signup(alice);

    expect(JSON.stringify(res.body)).not.toMatch(/password/i);
    const stored = await findUserByUsername('alice_1');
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
    ['username with @', { username: 'a@b' }, 'username'],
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
    expect(res.body).toMatchObject({ user: { username: 'alice_1' }, token: expect.any(String) });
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

describe('GET /me with a login token', () => {
  it('returns the account the token belongs to', async () => {
    const { body } = await signup(alice);

    const res = await withToken(request(app).get('/me'), body.token);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ kind: 'user', user: body.user });
  });

  it('a changed or expired login token → 401 INVALID_TOKEN', async () => {
    const { body } = await signup(alice);
    const changed = `${body.token.slice(0, -2)}xx`;
    const expired = await new SignJWT()
      .setProtectedHeader({ alg: 'HS256' })
      .setSubject(body.user.id)
      .setExpirationTime(Math.floor(Date.now() / 1000) - 60)
      .sign(new TextEncoder().encode(env.JWT_SECRET));

    for (const token of [changed, expired]) {
      const res = await withToken(request(app).get('/me'), token);
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('INVALID_TOKEN');
    }
  });

  it('a valid token for an account that no longer exists → 401', async () => {
    const { body } = await signup(alice);
    clearUsers(); // the account is gone; the token is still validly signed

    const res = await withToken(request(app).get('/me'), body.token);

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_TOKEN');
  });
});

describe('playing with an account (requirePlayer)', () => {
  it('a login token can create and join games; the player shows as a user', async () => {
    const { body: account } = await signup(alice);
    const guest = (await request(app).post('/guests')).body;

    const created = await withToken(request(app).post('/games'), account.token).send({
      color: 'white',
    });
    const joined = await withToken(
      request(app).post(`/games/${created.body.gameId}/join`),
      guest.token,
    );

    expect(created.status).toBe(201);
    expect(joined.body).toMatchObject({
      status: 'active',
      white: { playerId: account.user.id, name: 'alice_1', kind: 'user' },
      black: { playerId: guest.guestId, kind: 'guest' },
    });
  });

  it('an unknown token → 401 INVALID_TOKEN', async () => {
    const res = await withToken(request(app).post('/games'), 'not-a-real-token');

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_TOKEN');
  });
});

describe('GET /me/games', () => {
  it("lists the player's games, newest first, with their color and opponent", async () => {
    const { body: account } = await signup(alice);
    const guest = (await request(app).post('/guests')).body;
    const first = await withToken(request(app).post('/games'), account.token).send({
      color: 'black',
    });
    await withToken(request(app).post(`/games/${first.body.gameId}/join`), guest.token);
    await new Promise((r) => setTimeout(r, 5)); // a later createdAt
    const second = await withToken(request(app).post('/games'), guest.token);

    const mine = await withToken(request(app).get('/me/games'), account.token);
    const guestGames = await withToken(request(app).get('/me/games'), guest.token);

    expect(mine.status).toBe(200);
    expect(mine.body).toEqual([
      expect.objectContaining({
        gameId: first.body.gameId,
        status: 'active',
        yourColor: 'black',
        opponent: expect.objectContaining({ playerId: guest.guestId }),
        movesPlayed: 0,
      }),
    ]);
    expect(guestGames.body.map((g: { gameId: string }) => g.gameId)).toEqual([
      second.body.gameId,
      first.body.gameId,
    ]);
  });

  it('no games yet → []', async () => {
    const guest = (await request(app).post('/guests')).body;

    const res = await withToken(request(app).get('/me/games'), guest.token);

    expect(res.body).toEqual([]);
  });

  it('requires a token (and "mine" is not read as a game id)', async () => {
    const res = await request(app).get('/me/games');

    expect(res.status).toBe(401);
  });
});
