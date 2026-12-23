/**
 * Admins and bans (GitHub issue #133) on a real Postgres (PGlite, every migration applied, 0010
 * included): better-auth's admin plugin on the Drizzle adapter writes users.role, banned,
 * ban_reason and ban_expires (no sessions.impersonated_by: impersonation is off), the default
 * admin is created in the real tables, and the admin API works through the whole app.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import type { Express } from 'express';
import type { Response } from 'supertest';
import { createApp } from '../../src/app.js';
import { createAuth, createDrizzleAuthDatabase, setAuth } from '../../src/auth/auth.js';
import { hashPassword } from '../../src/lib/auth/password.js';
import { ensureDefaultAdmin } from '../../src/services/default-admin.service.js';
import { type EndedSession, onSessionEnded } from '../../src/services/session-events.js';
import { request } from '../support/request.js';
import { testAuth } from '../support/test-auth.js';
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
  setAuth(testAuth);
  await database.close();
});

// The default admin's settings in the tests (tests/setup-env.ts).
const ADMIN = { username: 'admin', password: 'test-only-admin-password' };
const PASSWORD = 'password123';

/** The Cookie header a browser would send back after this answer. */
function readCookies(res: Response): string {
  return ([] as string[])
    .concat(res.headers['set-cookie'] ?? [])
    .map((cookie) => cookie.split(';')[0]!)
    .join('; ');
}

const signIn = (username: string, password = PASSWORD) =>
  request(app).post('/api/auth/sign-in/username').send({ username, password });

async function signUp(username: string) {
  await request(app)
    .post('/api/auth/sign-up/email')
    .send({ username, email: `${username}@example.com`, password: PASSWORD })
    .expect(200);
}

/** The default admin, created as at startup, signed in. */
async function signInAsDefaultAdmin(): Promise<string> {
  await ensureDefaultAdmin();
  return readCookies(await signIn(ADMIN.username, ADMIN.password).expect(200));
}

const userRow = async (username: string) =>
  (
    await database.query<Record<string, unknown>>(
      'select role, banned, ban_reason, ban_expires from users where username = $1',
      [username],
    )
  )[0];

const sessionCount = async (username: string) =>
  (
    await database.query<{ n: number }>(
      'select count(*)::int as n from sessions s join users u on u.id = s.user_id where u.username = $1',
      [username],
    )
  )[0]!.n;

describe('the users columns (migration 0010)', () => {
  it('a new account is a user, not banned', async () => {
    await signUp('alice');

    expect(await userRow('alice')).toEqual({
      role: 'user',
      banned: false,
      ban_reason: null,
      ban_expires: null,
    });
  });

  it('the admin_users table is gone', async () => {
    const tables = await database.query<{ name: string }>(
      "select table_name as name from information_schema.tables where table_name = 'admin_users'",
    );
    expect(tables).toEqual([]);
  });
});

describe('the default admin on the real tables', () => {
  it('created once with role admin and a bcrypt password; signs in and may use /admin', async () => {
    await expect(ensureDefaultAdmin()).resolves.toBe('created');
    await expect(ensureDefaultAdmin()).resolves.toBe('exists');

    expect(await userRow('admin')).toMatchObject({ role: 'admin', banned: false });
    const accounts = await database.query<{ provider_id: string; password: string }>(
      'select provider_id, password from accounts',
    );
    expect(accounts).toEqual([
      { provider_id: 'credential', password: expect.stringMatching(/^\$2b\$12\$/) },
    ]);

    const cookie = readCookies(await signIn(ADMIN.username, ADMIN.password).expect(200));
    const session = await request(app).get('/admin/session').set('Cookie', cookie);
    expect(session.body).toEqual({ username: 'admin', role: 'admin' });
  });

  it('a player with that username → not created, not promoted', async () => {
    const [user] = await database.query<{ id: string }>(
      "insert into users (username, email, name) values ('admin', 'someone@example.com', 'admin') returning id",
    );
    await database.query(
      `insert into accounts (account_id, provider_id, user_id, password) values ($1::text, 'credential', $1::uuid, $2)`,
      [user!.id, await hashPassword(PASSWORD)],
    );

    await expect(ensureDefaultAdmin()).resolves.toBe('taken-by-player');

    expect(await userRow('admin')).toMatchObject({ role: 'user' });
    expect((await database.query('select id from users')).length).toBe(1);
  });
});

describe('the admin API on the real tables', () => {
  let admin: string;
  beforeEach(async () => {
    admin = await signInAsDefaultAdmin();
  });

  it('ban: the columns are set, the sessions deleted and announced as "banned"; sign-in refused', async () => {
    await signUp('alice');
    const ended: EndedSession[] = [];
    const stop = onSessionEnded((session) => ended.push(session));
    try {
      const res = await request(app)
        .post('/admin/users/alice/ban')
        .set('Cookie', admin)
        .send({ reason: 'cheating', days: 7 });

      expect(res.status).toBe(200);
      const row = await userRow('alice');
      expect(row).toMatchObject({ banned: true, ban_reason: 'cheating' });
      expect(new Date(row!.ban_expires as string).getTime()).toBeGreaterThan(Date.now());
      expect(await sessionCount('alice')).toBe(0);
      expect(ended.map((session) => session.reason)).toEqual(['banned']);
    } finally {
      stop();
    }
    const refused = await signIn('alice');
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('BANNED_USER');
  });

  it('unban: the columns are cleared; sign-in works', async () => {
    await signUp('alice');
    await request(app)
      .post('/admin/users/alice/ban')
      .set('Cookie', admin)
      .send({ reason: 'cheating' })
      .expect(200);

    await request(app).post('/admin/users/alice/unban').set('Cookie', admin).expect(200);

    expect(await userRow('alice')).toEqual({
      role: 'user',
      banned: false,
      ban_reason: null,
      ban_expires: null,
    });
    expect((await signIn('alice')).status).toBe(200);
  });

  it('end sessions: every session row of that user deleted, announced as "ended"', async () => {
    await signUp('alice');
    await signUp('bob');
    const ended: EndedSession[] = [];
    const stop = onSessionEnded((session) => ended.push(session));
    try {
      await request(app).post('/admin/users/alice/end-sessions').set('Cookie', admin).expect(204);
    } finally {
      stop();
    }

    expect(await sessionCount('alice')).toBe(0);
    expect(await sessionCount('bob')).toBe(1);
    expect(ended.map((session) => session.reason)).toEqual(['ended']);
  });

  it('list: newest first, search and total in SQL', async () => {
    for (const name of ['alice', 'bob', 'charlie']) await signUp(name);
    await database.query(
      `update users set created_at = now() - (case username
         when 'admin' then interval '4 days' when 'alice' then interval '3 days'
         when 'bob' then interval '2 days' else interval '1 day' end)`,
    );

    const all = await request(app).get('/admin/users').set('Cookie', admin);
    const search = await request(app).get('/admin/users?search=LI&pageSize=1').set('Cookie', admin);

    const names = (res: Response) =>
      res.body.users.map((user: { username: string }) => user.username);
    expect(names(all)).toEqual(['charlie', 'bob', 'alice', 'admin']);
    expect(all.body.total).toBe(4);
    expect(names(search)).toEqual(['charlie']);
    expect(search.body).toMatchObject({ total: 2, page: 1, pageSize: 1 });
  });
});
