/**
 * better-auth at /api/auth (GitHub issues #130, #131) against a real Postgres (PGlite, every
 * migration applied), through the whole app (createApp): the mount and its body limit, the CSRF
 * check and trusted origins, the schema it writes, bcrypt, today's username rules, reserved names,
 * the 72-byte limit on every route that takes a password, /update-user switched off (PR #140
 * review), and since #131 the sessions on the real tables: the rows written, renewal, the
 * sign-out hook and the answers without the token or ids.
 *
 * The app's own configuration (createAuth) on the Drizzle adapter, installed with setAuth for this
 * file (the other tests use the in-memory adapter).
 */
import {
  afterAll,
  afterEach,
  beforeAll,
  beforeEach,
  describe,
  expect,
  it,
  jest,
} from '@jest/globals';
import supertest from 'supertest';
import type { Express } from 'express';
import { is } from 'drizzle-orm';
import { getTableConfig, PgTable } from 'drizzle-orm/pg-core';
import * as schema from '../../src/db/schema/index.js';
import { createApp } from '../../src/app.js';
import { createAuth, createDrizzleAuthDatabase, getAuth, setAuth } from '../../src/auth/auth.js';
import { hashPassword } from '../../src/lib/auth/password.js';
import { setLogListener, type LogDetails } from '../../src/lib/logger/index.js';
import { type EndedSession, onSessionEnded } from '../../src/services/session-events.js';
import { DAY_MS, moveClockBy } from '../support/clock.js';
import { request } from '../support/request.js';
import { markEmailVerified } from '../support/test-auth.js';
import { useTestDatabase, type TestDatabase } from '../support/test-database.js';

let database: TestDatabase;
let app: Express;

beforeAll(async () => {
  database = await useTestDatabase();
  setAuth(createAuth(createDrizzleAuthDatabase(database.db)));
  app = createApp();
}, 60_000);
beforeEach(async () => {
  await database.empty();
});
afterAll(async () => {
  await database.close();
});

const signUp = (body: object) => request(app).post('/api/auth/sign-up/email').send(body);
const signInWithUsername = (username: string, password: string) =>
  request(app).post('/api/auth/sign-in/username').send({ username, password });
const signInWithEmail = (email: string, password: string) =>
  request(app).post('/api/auth/sign-in/email').send({ email, password });

const dan = { username: 'dan-1', email: 'dan@example.com', password: 'password123' };

/** The session cookie a response sets ("name=value"), or undefined. */
function readSessionCookie(response: { headers: Record<string, unknown> }): string | undefined {
  const cookies = (response.headers['set-cookie'] as string[] | undefined) ?? [];
  return cookies.find((cookie) => cookie.startsWith('qc.session_token='))?.split(';')[0];
}

/** A user with a bcrypt password and a verified email, written the way better-auth stores one. */
async function insertPasswordUser(username: string, email: string, password: string) {
  const [user] = await database.query<{ id: string }>(
    'insert into users (username, email, name, email_verified) values ($1, $2, $1, true) returning id',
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

describe('sign-up', () => {
  it('creates the user, its password account (bcrypt) and a hashed code; no session yet (#18)', async () => {
    const response = await signUp({
      username: '  Dan-1 ',
      email: 'Dan@Example.com',
      password: 'password123',
    });

    expect(response.status).toBe(200);
    expect(readSessionCookie(response)).toBeUndefined();
    const [user] = await database.query<Record<string, unknown>>('select * from users');
    // Trimmed and lowercase; name = the username (none was sent).
    expect(user).toMatchObject({
      username: 'dan-1',
      email: 'dan@example.com',
      name: 'dan-1',
      display_username: 'dan-1',
      email_verified: false,
      verified_at: null,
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
    expect(await count('sessions')).toBe(0);
    const codes = await database.query<Record<string, unknown>>('select * from verifications');
    expect(codes).toHaveLength(1);
    expect(codes[0]!.identifier).toContain('dan@example.com');
    expect(codes[0]!.value).not.toMatch(/^\d{6}/); // never the code itself
  });

  it.each(['guest_123', 'Admin', 'the_quickchess_team', 'api'])(
    'a reserved username (%s) → 400 VALIDATION_ERROR, nothing written',
    async (username) => {
      const response = await signUp({ ...dan, username });

      expect(response.status).toBe(400);
      expect(response.body).toEqual({
        code: 'VALIDATION_ERROR',
        message: 'This username is reserved',
        details: [{ path: 'username', message: 'This username is reserved' }],
      });
      expect(await count('users')).toBe(0);
    },
  );

  it("QuickChess's sign-up rules apply: an email as username, a short password, a bad email", async () => {
    const cases: [object, string, string][] = [
      [{ ...dan, username: 'dan@x.com' }, 'username', 'Username cannot be an email address'],
      [{ ...dan, password: 'short' }, 'password', 'Password must be at least 8 characters'],
      [{ ...dan, email: 'dan@1' }, 'email', 'Must be a valid email'],
      [
        { ...dan, username: 'dan k' },
        'username',
        'Username may contain letters, numbers and special characters, but no spaces',
      ],
    ];
    for (const [body, path, message] of cases) {
      const response = await signUp(body);
      expect(response.status).toBe(400);
      // details: the field, so the sign-up page shows the message under it (GitHub issue #172).
      expect(response.body).toEqual({
        code: 'VALIDATION_ERROR',
        message,
        details: [{ path, message }],
      });
    }
    expect(await count('users')).toBe(0);
  });

  it('several problems → one detail per field; the message is the first one (GitHub issue #172)', async () => {
    const response = await signUp({ username: 'admin', email: 'dan@1', password: 'short' });

    expect(response.status).toBe(400);
    expect(response.body).toEqual({
      code: 'VALIDATION_ERROR',
      message: 'This username is reserved',
      details: [
        { path: 'username', message: 'This username is reserved' },
        { path: 'email', message: 'Must be a valid email' },
        { path: 'password', message: 'Password must be at least 8 characters' },
      ],
    });
    expect(await count('users')).toBe(0);
  });

  it('a missing body → a VALIDATION_ERROR on each required field', async () => {
    const response = await signUp({});

    expect(response.status).toBe(400);
    expect(response.body.code).toBe('VALIDATION_ERROR');
    expect(response.body.details.map((issue: { path: string }) => issue.path)).toEqual([
      'username',
      'email',
      'password',
    ]);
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
    expect(await count('sessions')).toBe(1); // one device per account: the second replaced the first
  });

  it('one device per account: a sign-in ends the other sessions, announced as signed in elsewhere', async () => {
    const ended: EndedSession[] = [];
    const stop = onSessionEnded((session) => ended.push(session));
    try {
      const first = readSessionCookie(await signInWithUsername('dan-1', 'password123'))!;
      const [old] = await database.query<{ id: string; user_id: string }>(
        'select id, user_id from sessions',
      );
      const second = readSessionCookie(await signInWithEmail('dan@example.com', 'password123'))!;

      expect(await count('sessions')).toBe(1);
      expect(ended).toEqual([
        { userId: old!.user_id, sessionId: old!.id, reason: 'signed_in_elsewhere' },
      ]);
      // The first device is told why (the cookie cache is bypassed by a fresh read).
      const me = await request(app).get('/me').set('Cookie', first);
      expect(me.status).toBe(401);
      expect(me.body.error.code).toBe('SIGNED_IN_ELSEWHERE');
      expect((await request(app).get('/me').set('Cookie', second)).status).toBe(200);
    } finally {
      stop();
    }
  });

  it('a wrong password or an unknown user → 401, the same answer', async () => {
    const wrong = await signInWithUsername('dan-1', 'password124');
    const unknown = await signInWithUsername('nobody', 'password123');

    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(wrong.body).toEqual(unknown.body);
    expect(await count('sessions')).toBe(0);
  });

  it('a user without a password account (e.g. Google only, #135) → 401', async () => {
    await database.query(
      "insert into users (username, email, name) values ('nopass', 'nopass@example.com', 'nopass')",
    );

    expect((await signInWithUsername('nopass', 'password123')).status).toBe(401);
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

    // (/change-password takes passwords too; it is switched off, see below.)
    it.each([
      ['/reset-password', { token: 'any', newPassword: hindi }],
      ['/verify-password', { password: hindi }],
    ])('%s %j → 400 PASSWORD_TOO_LONG, nothing changed', async (path, body) => {
      const before = await database.query('select password from accounts');

      const response = await request(app).post(`/api/auth${path}`).set('Cookie', cookie).send(body);

      expect(response.status).toBe(400);
      expect(response.body).toMatchObject({ code: 'PASSWORD_TOO_LONG' });
      expect(await database.query('select password from accounts')).toEqual(before);
    });

    it('a password within the limit is accepted (the check doesn’t block the route)', async () => {
      const response = await request(app)
        .post('/api/auth/verify-password')
        .set('Cookie', cookie)
        .send({ password: 'password123' });

      expect(response.status).toBe(200);
    });
  });
});

describe('switched-off routes', () => {
  it('/update-user (no rename feature) → 404, even signed in with a reserved username; nothing changes', async () => {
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

  // Both answer with session tokens in the body (PR #163 review); the app doesn't use them yet.
  it('/list-sessions → 404: no session tokens in an answer', async () => {
    await insertPasswordUser('dan-1', 'dan@example.com', 'password123');
    const cookie = readSessionCookie(await signInWithUsername('dan-1', 'password123'))!;
    await signInWithUsername('dan-1', 'password123'); // a second device

    const response = await request(app).get('/api/auth/list-sessions').set('Cookie', cookie);

    expect(response.status).toBe(404);
    const [{ token }] = (await database.query<{ token: string }>('select token from sessions')) as [
      { token: string },
    ];
    expect(response.text).not.toContain(token);
  });

  it('/change-password → 404: the password and the other sessions stay', async () => {
    await insertPasswordUser('dan-1', 'dan@example.com', 'password123');
    const cookie = readSessionCookie(await signInWithUsername('dan-1', 'password123'))!;
    await signInWithUsername('dan-1', 'password123'); // a second device

    const response = await request(app)
      .post('/api/auth/change-password')
      .set('Cookie', cookie)
      .send({
        currentPassword: 'password123',
        newPassword: 'password456',
        revokeOtherSessions: true,
      });

    expect(response.status).toBe(404);
    expect(response.body).not.toHaveProperty('token');
    expect((await signInWithUsername('dan-1', 'password123')).status).toBe(200);
    expect(await count('sessions')).toBe(1); // one device per account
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

  it('another site’s page can’t use a cookie session: 403 FORBIDDEN_ORIGIN, the session stays', async () => {
    await insertPasswordUser('dan-1', 'dan@example.com', 'password123');
    const cookie = readSessionCookie(await signInWithUsername('dan-1', 'password123'))!;

    const response = await supertest(app)
      .post('/api/auth/sign-out')
      .set('Origin', 'https://localhost') // the old Android app's page (before frontend #136)
      .set('Cookie', cookie)
      .send({});

    expect(response.status).toBe(403);
    expect(response.body.error).toMatchObject({ code: 'FORBIDDEN_ORIGIN' });
    expect(await count('sessions')).toBe(1);
  });

  it('the other routes still read JSON bodies (better-auth is before the general parser)', async () => {
    await insertPasswordUser('dan-1', 'dan@example.com', 'password123');
    const cookie = readSessionCookie(await signInWithUsername('dan-1', 'password123'))!;

    const response = await request(app)
      .post('/games')
      .set('Cookie', cookie)
      .send({ color: 'purple' });

    // Parsed and checked; without the body the color would default to random (201).
    expect(response.status).toBe(400);
    expect(response.body.error).toMatchObject({ code: 'VALIDATION_ERROR' });
  });
});

describe('sessions on the real tables (GitHub issue #131)', () => {
  afterEach(() => {
    jest.useRealTimers();
  });

  it('sign-up and sign-in write the expected rows: bcrypt in accounts, one session', async () => {
    const signedUp = await signUp({ ...dan, name: dan.username });
    expect(signedUp.status).toBe(200);
    await markEmailVerified(dan.email);
    const signedIn = await signInWithEmail('DAN@example.com', dan.password);
    expect(signedIn.status).toBe(200);

    const [user] = await database.query<Record<string, unknown>>('select * from users');
    expect(user).toMatchObject({ username: 'dan-1', name: 'dan-1', email_verified: true });
    expect(user!.verified_at).toBeInstanceOf(Date); // set with email_verified (GitHub issue #18)
    const accounts = await database.query<Record<string, unknown>>('select * from accounts');
    expect(accounts).toEqual([expect.objectContaining({ provider_id: 'credential' })]);
    expect(accounts[0]!.password).toMatch(/^\$2b\$12\$/);
    expect(await count('sessions')).toBe(1);
  });

  it('two sign-ups at once: the unique index keeps one user; the loser gets 422 FAILED_TO_CREATE_USER', async () => {
    // Two requests for the same username can both pass better-auth's "already taken?" check
    // before either inserts; the database's unique index then refuses the second insert. Two
    // real requests rarely interleave here, so the loser's check (the username plugin's
    // adapter.findOne) is made to miss the first user instead: the same state as the race.
    await signUp({ ...dan, name: dan.username }).expect(200);
    const { adapter } = await getAuth().$context;
    const findOne = adapter.findOne.bind(adapter);
    let missed = false;
    const spy = jest.spyOn(adapter, 'findOne').mockImplementation(async (query) => {
      if (!missed && query.model === 'user' && query.where?.[0]?.field === 'username') {
        missed = true;
        return null;
      }
      return findOne(query);
    });

    try {
      const loser = await signUp({ ...dan, email: 'other@example.com', name: dan.username });

      expect(loser.status).toBe(422);
      expect(loser.body.code).toBe('FAILED_TO_CREATE_USER');
      expect(await count('users')).toBe(1);
    } finally {
      spy.mockRestore();
    }
  });

  it('sign-out when the session row cannot be deleted: still 200, cookies removed, error logged (#137)', async () => {
    // better-auth's own behaviour (sign-out.mjs): it logs the failed delete and removes the
    // cookies anyway, as the old /auth/logout did. Pinned so an upgrade that changes it fails here.
    await insertPasswordUser('dan-1', 'dan@example.com', 'password123');
    const cookie = readSessionCookie(await signInWithUsername('dan-1', 'password123'))!;
    const { adapter } = await getAuth().$context;
    const remove = adapter.delete.bind(adapter);
    const spy = jest.spyOn(adapter, 'delete').mockImplementation(async (query) => {
      if (query.model === 'session') throw new Error('database down');
      return remove(query);
    });
    const logs: LogDetails[] = [];
    setLogListener((entry) => logs.push(entry.details));

    try {
      const response = await request(app).post('/api/auth/sign-out').set('Cookie', cookie).send({});

      expect(response.status).toBe(200);
      const expired = ((response.headers['set-cookie'] as unknown as string[]) ?? []).filter(
        (line) => /Max-Age=0/.test(line),
      );
      expect(expired).toEqual(
        expect.arrayContaining([
          expect.stringMatching(/^qc\.session_token=/),
          expect.stringMatching(/^qc\.session_data=/),
        ]),
      );
      expect(logs).toContainEqual(
        expect.objectContaining({
          level: 'error',
          service: 'auth',
          message: 'Failed to delete session from database',
        }),
      );
      expect(await count('sessions')).toBe(1); // the row stays until it runs out
    } finally {
      setLogListener(undefined);
      spy.mockRestore();
    }
  });

  it('impersonated_by exists for the admin plugin but stays empty: impersonation is off (#133, #137)', async () => {
    await insertPasswordUser('dan-1', 'dan@example.com', 'password123');
    const cookie = readSessionCookie(await signInWithUsername('dan-1', 'password123'))!;

    const [session] = await database.query<Record<string, unknown>>('select * from sessions');
    expect(session).toHaveProperty('impersonated_by', null);
    const impersonate = await request(app)
      .post('/api/auth/admin/impersonate-user')
      .set('Cookie', cookie)
      .send({ userId: session!.user_id });
    expect(impersonate.status).toBe(404);
  });

  it('the database has exactly the tables in use: nothing left of the old login (#137)', async () => {
    const tables = await database.query<{ name: string }>(
      "select table_name as name from information_schema.tables where table_schema = 'public' order by 1",
    );

    expect(tables.map(({ name }) => name)).toEqual([
      'accounts',
      'games',
      'insight_snapshots',
      'logs',
      'moves',
      'sessions',
      'users',
      'verifications',
    ]);
  });

  it('every column in the database is in the schema files and the other way round (#137)', async () => {
    // A column left behind by a removal (like the old login's password_hash), or a schema change
    // without its migration, fails here. Schema keys are camelCase; SQL names snake_case.
    const toSnakeCase = (key: string) => key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`);
    const inSchema = Object.values(schema)
      .filter((value) => is(value, PgTable))
      .flatMap((table) => {
        const { name, columns } = getTableConfig(table);
        return columns.map((column) => `${name}.${toSnakeCase(column.name)}`);
      })
      .sort();
    const inDatabase = (
      await database.query<{ name: string }>(
        "select table_name || '.' || column_name as name from information_schema.columns where table_schema = 'public'",
      )
    )
      .map(({ name }) => name)
      .sort();

    expect(inDatabase).toEqual(inSchema);
    expect(inDatabase.length).toBeGreaterThan(80); // the comparison really read both sides
  });

  it('sign-in and get-session answers carry no token and no ids', async () => {
    await insertPasswordUser('dan-1', 'dan@example.com', 'password123');
    const signIn = await signInWithUsername('dan-1', 'password123');
    const cookie = readSessionCookie(signIn)!;
    const [{ id: userId }] = (await database.query<{ id: string }>('select id from users')) as [
      { id: string },
    ];
    const [{ id: sessionId, token }] = (await database.query<{ id: string; token: string }>(
      'select id, token from sessions',
    )) as [{ id: string; token: string }];

    const session = await request(app).get('/api/auth/get-session').set('Cookie', cookie);

    for (const body of [signIn.body, session.body]) {
      const text = JSON.stringify(body);
      expect(text).not.toContain(token);
      expect(text).not.toContain(userId);
      expect(text).not.toContain(sessionId);
    }
    expect(session.body.user).toMatchObject({ username: 'dan-1' });
  });

  it('a session used after a day moves its expiry in the table; after 7 unused days it is refused', async () => {
    await insertPasswordUser('dan-1', 'dan@example.com', 'password123');
    const cookie = readSessionCookie(await signInWithUsername('dan-1', 'password123'))!;
    const expiry = async () =>
      (await database.query<{ expires_at: Date }>('select expires_at from sessions'))[0]!
        .expires_at;
    const first = await expiry();

    moveClockBy(DAY_MS + 1_000);
    await request(app).get('/me').set('Cookie', cookie).expect(200);
    expect((await expiry()).getTime()).toBeGreaterThan(first.getTime());

    moveClockBy(7 * DAY_MS + 1_000);
    const expired = await request(app).get('/me').set('Cookie', cookie);
    expect(expired.status).toBe(401);
    expect(expired.body.error.code).toBe('MISSING_TOKEN');
  });

  it('signing out deletes the row and announces that session ended (its sockets close)', async () => {
    const ended: EndedSession[] = [];
    const stop = onSessionEnded((session) => ended.push(session));
    try {
      await insertPasswordUser('dan-1', 'dan@example.com', 'password123');
      const cookie = readSessionCookie(await signInWithUsername('dan-1', 'password123'))!;
      const [row] = await database.query<{ id: string; user_id: string }>(
        'select id, user_id from sessions',
      );

      await request(app).post('/api/auth/sign-out').set('Cookie', cookie).expect(200);

      expect(await count('sessions')).toBe(0);
      expect(ended).toEqual([{ userId: row!.user_id, sessionId: row!.id, reason: 'signed_out' }]);
    } finally {
      stop();
    }
  });

  it('an expired session found on a read is deleted and announced as expired', async () => {
    const ended: EndedSession[] = [];
    const stop = onSessionEnded((session) => ended.push(session));
    try {
      await insertPasswordUser('dan-1', 'dan@example.com', 'password123');
      const cookie = readSessionCookie(await signInWithUsername('dan-1', 'password123'))!;

      moveClockBy(7 * DAY_MS + 1_000);
      await request(app).get('/me').set('Cookie', cookie).expect(401);

      expect(await count('sessions')).toBe(0);
      expect(ended).toEqual([expect.objectContaining({ reason: 'expired' })]);
    } finally {
      stop();
    }
  });
});
