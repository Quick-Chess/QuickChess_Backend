/**
 * better-auth at /api/auth (GitHub issue #130) against a real Postgres (PGlite, every migration
 * applied), through the whole app (createApp): the mount and its body limit, the CSRF check and
 * trusted origins, the schema it writes, bcrypt, today's username rules, reserved names, the
 * 72-byte limit on every route that takes a password, and /update-user switched off (PR #140
 * review).
 *
 * The app's own instance has sign-up off until the switch-over (#131); these tests build one with
 * it on, and one with it off.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import supertest from 'supertest';
import type { Express } from 'express';
import { createApp } from '../../src/app.js';
import { createAuth } from '../../src/auth/auth.js';
import { hashPassword } from '../../src/lib/auth/password.js';
import { request } from '../support/request.js';
import { useTestDatabase, type TestDatabase } from '../support/test-database.js';

let database: TestDatabase;
let app: Express;
let appWithoutSignUp: Express;

beforeAll(async () => {
  database = await useTestDatabase();
  app = createApp({ auth: createAuth(database.db, { signUpEnabled: true }) });
  appWithoutSignUp = createApp({ auth: createAuth(database.db, { signUpEnabled: false }) });
}, 60_000);
beforeEach(async () => {
  await database.empty();
});
afterAll(async () => {
  await database.close();
});

const signUp = (body: object, target = app) =>
  request(target).post('/api/auth/sign-up/email').send(body);
const signInWithUsername = (username: string, password: string) =>
  request(app).post('/api/auth/sign-in/username').send({ username, password });
const signInWithEmail = (email: string, password: string) =>
  request(app).post('/api/auth/sign-in/email').send({ email, password });

const dan = { username: 'dan-1', email: 'dan@example.com', password: 'password123' };

/** The session cookie a response sets ("name=value"), or undefined. */
function readSessionCookie(response: { headers: Record<string, unknown> }): string | undefined {
  const cookies = (response.headers['set-cookie'] as string[] | undefined) ?? [];
  return cookies.find((cookie) => cookie.startsWith('better-auth.session_token='))?.split(';')[0];
}

/** A user with a bcrypt password, written the way better-auth stores one. */
async function insertPasswordUser(username: string, email: string, password: string) {
  const [user] = await database.query<{ id: string }>(
    'insert into users (username, email, name) values ($1, $2, $1) returning id',
    [username, email],
  );
  await database.query(
    `insert into accounts (account_id, provider_id, user_id, password) values ($1, 'credential', $2, $3)`,
    [user!.id, user!.id, await hashPassword(password)],
  );
  return user!.id;
}

const count = async (table: string) =>
  (await database.query<{ n: number }>(`select count(*)::int as n from ${table}`))[0]!.n;

describe('sign-up (on only in this test instance until #131)', () => {
  it('creates the user, its password account (bcrypt) and a session; sets the cookie', async () => {
    const response = await signUp({
      username: '  Dan-1 ',
      email: 'Dan@Example.com',
      password: 'password123',
    });

    expect(response.status).toBe(200);
    expect(readSessionCookie(response)).toBeDefined();
    const [user] = await database.query<Record<string, unknown>>('select * from users');
    // Trimmed and lowercase; name = the username (none was sent); the old column stays empty.
    expect(user).toMatchObject({
      username: 'dan-1',
      email: 'dan@example.com',
      name: 'dan-1',
      display_username: 'dan-1',
      email_verified: false,
      password_hash: null,
    });
    expect(user!.id).toMatch(/^[0-9a-f-]{36}$/); // a UUID, like every user id
    const accounts = await database.query<Record<string, unknown>>('select * from accounts');
    expect(accounts).toEqual([
      expect.objectContaining({
        provider_id: 'credential',
        account_id: user!.id,
        user_id: user!.id,
      }),
    ]);
    expect(accounts[0]!.password).toMatch(/^\$2b\$12\$/); // bcrypt, 12 rounds
    expect(await count('sessions')).toBe(1);
  });

  it('off (the app’s setting until #131) → 400 EMAIL_PASSWORD_SIGN_UP_DISABLED, nothing written', async () => {
    const response = await signUp(dan, appWithoutSignUp);

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ code: 'EMAIL_PASSWORD_SIGN_UP_DISABLED' });
    expect(await count('users')).toBe(0);
  });

  it.each(['guest_123', 'Admin', 'the_quickchess_team', 'api'])(
    'a reserved username (%s) → 400 VALIDATION_ERROR, nothing written',
    async (username) => {
      const response = await signUp({ ...dan, username });

      expect(response.status).toBe(400);
      expect(response.body).toEqual({
        code: 'VALIDATION_ERROR',
        message: 'This username is reserved',
      });
      expect(await count('users')).toBe(0);
    },
  );

  it('the /auth/signup rules apply: an email as username, a short password, a bad email', async () => {
    const cases: [object, string][] = [
      [{ ...dan, username: 'dan@x.com' }, 'Username cannot be an email address'],
      [{ ...dan, password: 'short' }, 'Password must be at least 8 characters'],
      [{ ...dan, email: 'dan@1' }, 'Must be a valid email'],
      [
        { ...dan, username: 'dan k' },
        'Username may contain letters, numbers and special characters, but no spaces',
      ],
    ];
    for (const [body, message] of cases) {
      const response = await signUp(body);
      expect(response.status).toBe(400);
      expect(response.body).toEqual({ code: 'VALIDATION_ERROR', message });
    }
    expect(await count('users')).toBe(0);
  });

  it('displayUsername is always the username and no image is stored, whatever is sent', async () => {
    const response = await signUp({
      ...dan,
      displayUsername: 'Admin (official)',
      image: 'https://example.com/fake-badge.png',
    });

    expect(response.status).toBe(200);
    const [user] = await database.query<Record<string, unknown>>('select * from users');
    expect(user).toMatchObject({ username: 'dan-1', display_username: 'dan-1', image: null });
  });

  it('a taken username or email is refused', async () => {
    expect((await signUp(dan)).status).toBe(200);

    const sameName = await signUp({ ...dan, username: 'DAN-1', email: 'other@example.com' });
    expect(sameName.status).toBe(400);
    expect(sameName.body).toMatchObject({ code: 'USERNAME_IS_ALREADY_TAKEN' });

    const sameEmail = await signUp({ ...dan, username: 'other', email: 'DAN@example.com' });
    expect(sameEmail.status).toBe(422);
    expect(sameEmail.body).toMatchObject({ code: 'USER_ALREADY_EXISTS_USE_ANOTHER_EMAIL' });
    expect(await count('users')).toBe(1);
  });
});

describe('sign-in', () => {
  beforeEach(async () => {
    await insertPasswordUser('dan-1', 'dan@example.com', 'password123');
  });

  it('by username (any case, a name with symbols) or by email, with a bcrypt password', async () => {
    const byUsername = await signInWithUsername('DAN-1', 'password123');
    expect(byUsername.status).toBe(200);
    expect(byUsername.body.user).toMatchObject({ username: 'dan-1', email: 'dan@example.com' });
    expect(readSessionCookie(byUsername)).toBeDefined();

    const byEmail = await signInWithEmail('Dan@Example.com', 'password123');
    expect(byEmail.status).toBe(200);
    expect(await count('sessions')).toBe(2); // one per sign-in
  });

  it('a wrong password or an unknown user → 401, the same answer', async () => {
    const wrong = await signInWithUsername('dan-1', 'password124');
    const unknown = await signInWithUsername('nobody', 'password123');

    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body).toEqual(unknown.body);
    expect(await count('sessions')).toBe(0);
  });

  it('a user without a password account (made by the old /auth/signup) → 401', async () => {
    await database.query(
      "insert into users (username, email, password_hash) values ('olduser', 'old@example.com', $1)",
      [await hashPassword('password123')],
    );

    expect((await signInWithUsername('olduser', 'password123')).status).toBe(401);
  });

  it('the session cookie gives the session; signing out deletes it', async () => {
    const cookie = readSessionCookie(await signInWithUsername('dan-1', 'password123'))!;

    const session = await request(app).get('/api/auth/get-session').set('Cookie', cookie);
    expect(session.status).toBe(200);
    expect(session.body.user).toMatchObject({ username: 'dan-1' });

    const signOut = await request(app).post('/api/auth/sign-out').set('Cookie', cookie).send({});
    expect(signOut.status).toBe(200);
    expect(await count('sessions')).toBe(0);
  });
});

describe('passwords over 72 bytes (bcrypt would ignore the rest)', () => {
  // 40 characters but 120 bytes: under better-auth's own 72-character limit.
  const hindi = 'क'.repeat(40);

  it('sign-up → 400 PASSWORD_TOO_LONG, nothing written', async () => {
    const response = await signUp({ ...dan, password: hindi });

    expect(response.status).toBe(400);
    expect(response.body).toMatchObject({ code: 'PASSWORD_TOO_LONG' });
    expect(await count('users')).toBe(0);
  });

  it('sign-in → 400 PASSWORD_TOO_LONG, even when the first 72 bytes are right', async () => {
    await insertPasswordUser('dan-1', 'dan@example.com', 'क'.repeat(24)); // exactly 72 bytes

    expect((await signInWithUsername('dan-1', 'क'.repeat(24))).status).toBe(200);
    const tooLong = await signInWithUsername('dan-1', hindi);
    expect(tooLong.status).toBe(400);
    expect(tooLong.body).toMatchObject({ code: 'PASSWORD_TOO_LONG' });
  });

  describe('the other routes that take a password (signed in where the route needs it)', () => {
    let cookie: string;
    beforeEach(async () => {
      await insertPasswordUser('dan-1', 'dan@example.com', 'password123');
      cookie = readSessionCookie(await signInWithUsername('dan-1', 'password123'))!;
    });

    it.each([
      ['/change-password', { currentPassword: 'password123', newPassword: hindi }],
      ['/change-password', { currentPassword: hindi, newPassword: 'password456' }],
      ['/reset-password', { token: 'any', newPassword: hindi }],
      ['/verify-password', { password: hindi }],
    ])('%s %j → 400 PASSWORD_TOO_LONG, nothing changed', async (path, body) => {
      const before = await database.query('select password from accounts');

      const response = await request(app).post(`/api/auth${path}`).set('Cookie', cookie).send(body);

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ code: 'PASSWORD_TOO_LONG' });
      expect(await database.query('select password from accounts')).toEqual(before);
    });

    it('a new password within the limit is accepted (the check doesn’t block the route)', async () => {
      const response = await request(app)
        .post('/api/auth/change-password')
        .set('Cookie', cookie)
        .send({ currentPassword: 'password123', newPassword: 'password456' });

      expect(response.status).toBe(200);
      expect((await signInWithUsername('dan-1', 'password456')).status).toBe(200);
    });
  });
});

describe('/update-user is switched off (no rename feature)', () => {
  it('→ 404, even signed in with a reserved username; nothing changes', async () => {
    await insertPasswordUser('dan-1', 'dan@example.com', 'password123');
    const cookie = readSessionCookie(await signInWithUsername('dan-1', 'password123'))!;

    const response = await request(app)
      .post('/api/auth/update-user')
      .set('Cookie', cookie)
      .send({ username: 'admin', displayUsername: 'Admin (official)', image: 'x' });

    expect(response.status).toBe(404);
    const [user] = await database.query<Record<string, unknown>>('select * from users');
    expect(user).toMatchObject({ username: 'dan-1', display_username: null, image: null });
  });
});

describe('the mount in app.ts', () => {
  it('the CSRF check applies: no allowed Origin → 403 FORBIDDEN_ORIGIN', async () => {
    const response = await supertest(app)
      .post('/api/auth/sign-in/username')
      .send({ username: 'dan-1', password: 'password123' });

    expect(response.status).toBe(403);
    expect(response.body.error).toMatchObject({ code: 'FORBIDDEN_ORIGIN' });
  });

  it('a body over 100 kB → 413 PAYLOAD_TOO_LARGE, as on every other route', async () => {
    const response = await request(app)
      .post('/api/auth/sign-in/username')
      .send({ username: 'dan-1', password: 'x'.repeat(200 * 1024) });

    expect(response.status).toBe(413);
    expect(response.body.error).toMatchObject({ code: 'PAYLOAD_TOO_LARGE' });
  });

  it('form bodies still reach it after the parser', async () => {
    await insertPasswordUser('dan-1', 'dan@example.com', 'password123');

    const response = await request(app)
      .post('/api/auth/sign-in/email') // the username sign-in accepts JSON only
      .type('form')
      .send({ email: 'dan@example.com', password: 'password123' });

    expect(response.status).toBe(200);
    expect(readSessionCookie(response)).toBeDefined();
  });

  it('the app’s page (APP_ORIGINS) can’t use a cookie session: 403 INVALID_ORIGIN', async () => {
    await insertPasswordUser('dan-1', 'dan@example.com', 'password123');
    const cookie = readSessionCookie(await signInWithUsername('dan-1', 'password123'))!;

    // Passes the CSRF check as an app request (it has the app header, no qc_* cookie)...
    const response = await supertest(app)
      .post('/api/auth/sign-out')
      .set('Origin', 'https://localhost')
      .set('X-QuickChess-Client', 'android/2.0.0')
      .set('Cookie', cookie)
      .send({});

    // ...but better-auth trusts only the website.
    expect(response.status).toBe(403);
    expect(response.body).toMatchObject({ code: 'INVALID_ORIGIN' });
    expect(await count('sessions')).toBe(1);
  });

  it('the other routes still read JSON bodies (better-auth is before the general parser)', async () => {
    const response = await request(app)
      .post('/auth/login')
      .send({ login: 'nobody', password: 'x' });

    expect(response.status).toBe(401); // parsed and checked; a missing body would be 400
    expect(response.body.error).toMatchObject({ code: 'INVALID_CREDENTIALS' });
  });
});
