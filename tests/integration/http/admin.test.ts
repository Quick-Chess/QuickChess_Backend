/**
 * The admin dashboard's API: POST /admin/login and /admin/logout, and the routes behind
 * requireAdmin (/admin/logs, /admin/logs/summary, /admin/live).
 *
 * Admin accounts are kept in memory in tests (tests/support/memory-repositories.ts). The
 * password is hashed once for the whole file: bcrypt is slow on purpose.
 */
import { beforeAll, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { Response } from 'supertest';
import { createApp } from '../../../src/app.js';
import { env } from '../../../src/config/env.js';
import { hashPassword } from '../../../src/lib/auth/password.js';
import { createAdminToken } from '../../../src/lib/auth/tokens.js';
import {
  clearAdmins,
  clearUsers,
  memoryAdminUsersRepository,
} from '../../support/memory-repositories.js';
import { createTestPlayer } from '../../support/players.js';
import { request } from '../../support/request.js';

jest.setTimeout(20_000);

const app = createApp();

const admin = { username: 'boss', email: 'boss@example.com', password: 'admin password' };
let passwordHash: string;

beforeAll(async () => {
  passwordHash = await hashPassword(admin.password);
});

beforeEach(async () => {
  clearAdmins();
  clearUsers();
  await memoryAdminUsersRepository.createAdmin({
    username: admin.username,
    email: admin.email,
    passwordHash,
  });
});

function login(body: object) {
  return request(app).post('/admin/login').send(body);
}

/** The Set-Cookie header for the admin cookie, or undefined if the response set none. */
function adminSetCookie(res: Response): string | undefined {
  const setCookie = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
  return setCookie.find((cookie) => cookie.startsWith('qc_admin='));
}

/** Log in as the admin and return the cookie a browser would send back. */
async function loginAsAdmin(): Promise<string> {
  const res = await login({ login: admin.username, password: admin.password });
  return adminSetCookie(res)!.split(';')[0]!;
}

const PROTECTED_ROUTES = ['/admin/logs', '/admin/logs/summary', '/admin/live'];

describe('POST /admin/login', () => {
  it('right password → 204 and the admin cookie (httpOnly, Strict, only for /admin)', async () => {
    const res = await login({ login: admin.username, password: admin.password });

    expect(res.status).toBe(204);
    const cookie = adminSetCookie(res);
    expect(cookie).toMatch(/^qc_admin=[\w-]+\.[\w-]+\.[\w-]+;/);
    expect(cookie).toMatch(/; Path=\/admin(;|$)/);
    expect(cookie).toMatch(/; HttpOnly/);
    expect(cookie).toMatch(/; Secure/);
    expect(cookie).toMatch(/; SameSite=Strict/);
    expect(cookie).toMatch(/; Max-Age=28800;/); // 8 hours
  });

  it('works with the email too, in any case', async () => {
    const res = await login({ login: 'BOSS@example.com', password: admin.password });

    expect(res.status).toBe(204);
  });

  it('wrong password and unknown admin get the same 401, and no cookie', async () => {
    const wrongPassword = await login({ login: admin.username, password: 'not it at all' });
    const unknown = await login({ login: 'nobody', password: admin.password });

    for (const res of [wrongPassword, unknown]) {
      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
      expect(adminSetCookie(res)).toBeUndefined();
    }
    expect(wrongPassword.body.error.message).toBe(unknown.body.error.message);
  });

  it("a player's username and password don't work here (separate accounts)", async () => {
    await request(app)
      .post('/auth/signup')
      .send({ username: 'alice', email: 'alice@example.com', password: admin.password })
      .expect(201);

    const res = await login({ login: 'alice', password: admin.password });

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_CREDENTIALS');
  });

  it('missing fields → 400', async () => {
    const res = await login({ login: admin.username });

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('routes that need an admin (requireAdmin)', () => {
  it.each(PROTECTED_ROUTES)(
    '%s without the admin cookie → 401 ADMIN_LOGIN_REQUIRED',
    async (url) => {
      const res = await request(app).get(url);

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('ADMIN_LOGIN_REQUIRED');
    },
  );

  it('with the admin cookie → the live numbers', async () => {
    const cookie = await loginAsAdmin();

    const res = await request(app).get('/admin/live').set('Cookie', cookie);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      serverStartedAt: expect.any(String),
      games: {
        waiting: 0,
        active: 0,
        inRematchWindow: 0,
        maxLiveGames: env.MAX_LIVE_GAMES,
        startedSinceServerStart: expect.any(Number),
        finishedSinceServerStart: expect.any(Number),
      },
      playersInGames: { players: 0, connections: 0 },
    });
  });

  it.each(PROTECTED_ROUTES)(
    "%s with a player's session (as itself or as the admin cookie) → 401",
    async (url) => {
      const player = await createTestPlayer();
      const sessionValue = player.cookie.replace('qc.session_token=', '');

      const asSession = await request(app).get(url).set('Cookie', player.cookie);
      const asAdmin = await request(app).get(url).set('Cookie', `qc_admin=${sessionValue}`);

      for (const res of [asSession, asAdmin]) {
        expect(res.status).toBe(401);
        expect(res.body.error.code).toBe('ADMIN_LOGIN_REQUIRED');
      }
    },
  );

  it("and the other way: an admin's cookie is not a player's session (even with a player's id)", async () => {
    // The id is a real player's, so only the kind of credential can refuse it.
    const player = await createTestPlayer();
    const adminToken = await createAdminToken(player.playerId);
    const adminCookie = await loginAsAdmin();

    for (const cookie of [adminCookie, `qc.session_token=${adminToken}`]) {
      const res = await request(app).get('/me').set('Cookie', cookie);

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('MISSING_TOKEN');
    }
  });

  it('an admin deleted after logging in is locked out at once', async () => {
    const cookie = await loginAsAdmin();
    clearAdmins(); // the admin_users row is gone

    const res = await request(app).get('/admin/live').set('Cookie', cookie);

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('ADMIN_LOGIN_REQUIRED');
  });

  it('a fake or changed token → 401', async () => {
    const cookie = await loginAsAdmin();
    const changed = cookie.slice(0, -2) + (cookie.endsWith('AA') ? 'BB' : 'AA');

    for (const value of ['qc_admin=not-a-jwt', changed]) {
      const res = await request(app).get('/admin/live').set('Cookie', value);
      expect(res.status).toBe(401);
    }
  });
});

describe('POST /admin/logout', () => {
  it('→ 204 and the admin cookie is removed', async () => {
    const res = await request(app)
      .post('/admin/logout')
      .set('Cookie', await loginAsAdmin());

    expect(res.status).toBe(204);
    const cookie = adminSetCookie(res);
    expect(cookie).toMatch(/^qc_admin=;/);
    expect(cookie).toMatch(/; Path=\/admin(;|$)/);
    expect(cookie).toMatch(/Expires=Thu, 01 Jan 1970/);
  });
});
