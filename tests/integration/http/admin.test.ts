/**
 * The admin API (GitHub issue #133): who may use /admin (requireAdmin), GET /admin/session and
 * /admin/live, and the users: list, ban, unban, end sessions. Admins are better-auth accounts with
 * role 'admin' (tests/support/players.ts createTestAdmin); bans are the admin plugin's, on the
 * tests' in-memory better-auth.
 *
 * /admin/logs and /admin/logs/summary read the database; their answers are tested on PGlite
 * (tests/db/admin-logs.http.test.ts). Here only who may call them.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { Response } from 'supertest';
import { createApp } from '../../../src/app.js';
import { env } from '../../../src/config/env.js';
import { resolveBotStrength } from '../../../src/engine/index.js';
import { gameManager } from '../../../src/services/game-manager.js';
import { finishedGame } from '../../support/db-rows.js';
import { DAY_MS, moveClockBy } from '../../support/clock.js';
import {
  clearSavedGames,
  clearUsers,
  memoryGamesRepository,
} from '../../support/memory-repositories.js';
import { createTestAdmin, createTestPlayer, type TestPlayer } from '../../support/players.js';
import { request } from '../../support/request.js';
import {
  markEmailVerified,
  storedSessions,
  storedUsers,
  type StoredUser,
} from '../../support/test-auth.js';

jest.setTimeout(20_000);

const app = createApp();
const PASSWORD = 'password123';

beforeEach(() => {
  clearUsers();
  gameManager.clear();
  clearSavedGames();
});
afterEach(() => {
  jest.useRealTimers();
});

// ── helpers ──────────────────────────────────────────────────────────────────

/** The Cookie header a browser would send back after this answer (every cookie it set). */
function readCookies(res: Response): string {
  const setCookie = ([] as string[]).concat(res.headers['set-cookie'] ?? []);
  return setCookie.map((cookie) => cookie.split(';')[0]!).join('; ');
}

function findStoredUser(username: string): StoredUser {
  const user = storedUsers().find((row) => row.username === username);
  if (!user) throw new Error(`no user ${username}`);
  return user;
}

/**
 * An account with a password, signed in through better-auth like the website: the Cookie header
 * holds the session cookie and the 5-minute cache cookie (qc.session_data).
 */
async function signUpAndSignIn(username: string, role: 'user' | 'admin' = 'user') {
  await request(app)
    .post('/api/auth/sign-up/email')
    .send({ username, email: `${username}@example.com`, password: PASSWORD })
    .expect(200);
  await markEmailVerified(`${username}@example.com`);
  findStoredUser(username).role = role;
  return readCookies(await signIn(username).expect(200));
}

const signIn = (username: string) =>
  request(app).post('/api/auth/sign-in/username').send({ username, password: PASSWORD });

const sessionsOf = (player: { playerId: string }) =>
  storedSessions().filter((row) => row.userId === player.playerId);

const ban = (admin: TestPlayer, username: string, body: object) =>
  request(app).post(`/admin/users/${username}/ban`).set('Cookie', admin.cookie).send(body);

/** Every admin route, with a body that would pass validation. */
const ADMIN_ROUTES: [method: 'get' | 'post', url: string][] = [
  ['get', '/admin/session'],
  ['get', '/admin/live'],
  ['get', '/admin/bots'],
  ['get', '/admin/logs'],
  ['get', '/admin/logs/summary'],
  ['get', '/admin/users'],
  ['post', '/admin/users/alice/ban'],
  ['post', '/admin/users/alice/unban'],
  ['post', '/admin/users/alice/end-sessions'],
];

const callRoute = (method: 'get' | 'post', url: string, cookie?: string) => {
  const call = request(app)[method](url);
  if (cookie) call.set('Cookie', cookie);
  return method === 'post' ? call.send({ reason: 'test' }) : call;
};

// ── who may use /admin ───────────────────────────────────────────────────────

describe('requireAdmin', () => {
  it.each(ADMIN_ROUTES)(
    '%s %s without a session → 401 ADMIN_LOGIN_REQUIRED',
    async (method, url) => {
      const res = await callRoute(method, url);

      expect(res.status).toBe(401);
      expect(res.body.error.code).toBe('ADMIN_LOGIN_REQUIRED');
    },
  );

  it.each(ADMIN_ROUTES)("%s %s with a player's session → 403 NOT_AN_ADMIN", async (method, url) => {
    const player = await createTestPlayer('alice');

    const res = await callRoute(method, url, player.cookie);

    expect(res.status).toBe(403);
    expect(res.body.error).toMatchObject({
      code: 'NOT_AN_ADMIN',
      message: 'This account is not an admin',
    });
  });

  it('an unknown /admin path: 401 without a session, 404 for an admin', async () => {
    const admin = await createTestAdmin();

    const anonymous = await request(app).get('/admin/nothing-here');
    const asAdmin = await request(app).get('/admin/nothing-here').set('Cookie', admin.cookie);

    expect(anonymous.status).toBe(401);
    expect(asAdmin.status).toBe(404);
    expect(asAdmin.body.error.code).toBe('ROUTE_NOT_FOUND');
  });

  it('a changed or unknown session cookie → 401', async () => {
    const admin = await createTestAdmin();
    const changed = admin.cookie.slice(0, -2) + (admin.cookie.endsWith('AA') ? 'BB' : 'AA');

    for (const cookie of [changed, 'qc.session_token=unknown.token']) {
      const res = await request(app).get('/admin/session').set('Cookie', cookie);
      expect(res.status).toBe(401);
    }
  });

  it('the old admin cookie (qc_admin, before #133) means nothing any more', async () => {
    const res = await request(app).get('/admin/session').set('Cookie', 'qc_admin=a.b.c');

    expect(res.status).toBe(401);
  });

  it('signed out → 401 at once, even with the 5-minute cache cookie (GitHub issue #8)', async () => {
    const cookies = await signUpAndSignIn('boss', 'admin');
    expect(cookies).toContain('qc.session_data=');
    await request(app).get('/admin/session').set('Cookie', cookies).expect(200);

    await request(app).post('/api/auth/sign-out').set('Cookie', cookies).expect(200);

    const res = await request(app).get('/admin/session').set('Cookie', cookies);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('ADMIN_LOGIN_REQUIRED');
    // A player route still trusts the cache for up to 5 minutes (accepted, DECISIONS Step 81):
    // the admin routes are the ones that read the database.
    await request(app).get('/me').set('Cookie', cookies).expect(200);
  });

  it('a role taken away applies at once, even with the cache cookie', async () => {
    const cookies = await signUpAndSignIn('boss', 'admin');
    await request(app).get('/admin/session').set('Cookie', cookies).expect(200);

    findStoredUser('boss').role = 'user';

    const res = await request(app).get('/admin/session').set('Cookie', cookies);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('NOT_AN_ADMIN');
  });

  it("better-auth's own admin routes are switched off (404), also for an admin", async () => {
    const admin = await createTestAdmin();
    const alice = await createTestPlayer('alice');

    const calls = [
      request(app).get('/api/auth/admin/list-users'),
      request(app).post('/api/auth/admin/ban-user').send({ userId: alice.playerId }),
      request(app).post('/api/auth/admin/set-role').send({ userId: alice.playerId, role: 'admin' }),
      request(app).post('/api/auth/admin/impersonate-user').send({ userId: alice.playerId }),
    ];
    for (const call of calls) {
      const res = await call.set('Cookie', admin.cookie);
      expect(res.status).toBe(404);
    }
    expect(findStoredUser('alice')).toMatchObject({ role: 'user', banned: false });
  });

  it('an admin is a normal player too: it can create a game', async () => {
    const admin = await createTestAdmin();

    const res = await request(app).post('/games').set('Cookie', admin.cookie).send({});

    expect(res.status).toBe(201);
  });
});

describe('GET /admin/session', () => {
  it('→ 200 { username, role }, nothing else', async () => {
    const admin = await createTestAdmin('boss');

    const res = await request(app).get('/admin/session').set('Cookie', admin.cookie);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ username: 'boss', role: 'admin' });
  });
});

describe('GET /admin/live', () => {
  it("→ this server's live numbers", async () => {
    const admin = await createTestAdmin();

    const res = await request(app).get('/admin/live').set('Cookie', admin.cookie);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      serverStartedAt: expect.any(String),
      games: {
        waiting: 0,
        active: 0,
        publicGames: 0,
        maxLiveGames: env.MAX_LIVE_GAMES,
        startedSinceServerStart: expect.any(Number),
        finishedSinceServerStart: expect.any(Number),
      },
      playersInGames: { players: 0, connections: 0 },
      spectators: 0,
      bots: expect.any(Object),
    });
  });

  it('→ the bot numbers (#95): engine, games and the last 24 hours (no last5m, #234)', async () => {
    const admin = await createTestAdmin();
    const player = await createTestPlayer('alice');
    const game = gameManager.createBotGame(
      player,
      'white',
      resolveBotStrength(
        { level: 2 },
        { eloRange: { min: 1320, max: 3190 }, maxMovetimeMs: 1_500 },
      ),
      null,
      'pip',
    );

    const res = await request(app).get('/admin/live').set('Cookie', admin.cookie);

    expect(res.status).toBe(200);
    expect(res.body.bots).toEqual({
      enabled: expect.any(Boolean),
      engine: expect.objectContaining({
        state: expect.stringMatching(/^(ready|degraded|unavailable)$/),
        restartsLastMinute: expect.any(Number),
        restartsLast24h: expect.any(Number),
      }),
      games: { active: 1, maxBotGames: env.MAX_BOT_GAMES, searching: 0 },
      last24h: {
        started: 1,
        startedByLevel: { '2': 1 },
        startedByCharacter: { pip: 1 },
        aborted: 0,
      },
    });
    // Counts only: nobody's id or name.
    expect(JSON.stringify(res.body.bots)).not.toMatch(
      new RegExp(`alice|${player.playerId}|${game.gameId}`),
    );
  });
});

describe('GET /admin/bots (#95)', () => {
  it('→ saved bot games by opponent and per day; people left out; no names', async () => {
    const admin = await createTestAdmin();
    const startedAt = new Date(Date.now() - 60 * 60_000);
    const player = { id: '00000000-0000-4000-8000-000000000001', name: 'alice' };
    await memoryGamesRepository.insertFinishedGame(
      finishedGame(
        player,
        { id: null, name: 'Pip · Level 1' },
        {
          startedAt,
          createdAt: startedAt,
          endedAt: new Date(startedAt.getTime() + 60_000),
          botColor: 'black',
          botLevel: 1,
          botCharacterId: 'pip',
          hintsUsed: 1,
          assisted: true,
        },
      ),
      [],
    );
    await memoryGamesRepository.insertFinishedGame(
      finishedGame(player, { id: null, name: 'bob' }, { startedAt, createdAt: startedAt }),
      [],
    );

    const res = await request(app)
      .get('/admin/bots?range=7d&utcOffset=330')
      .set('Cookie', admin.cookie);

    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({
      range: '7d',
      totals: { games: 1, playerWins: 1, hintsUsed: 1, assistedShare: 1, completionRate: 1 },
      byOpponent: [{ characterId: 'pip', level: 1, games: 1 }],
      perDay: [{ games: 1 }],
    });
    expect(JSON.stringify(res.body)).not.toMatch(/alice|bob|00000000-0000/);
  });

  it('the default range is 30 days', async () => {
    const admin = await createTestAdmin();
    const res = await request(app).get('/admin/bots').set('Cookie', admin.cookie);
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ range: '30d', totals: { games: 0 }, byOpponent: [] });
  });

  it.each(['range=1y', 'range=24h', 'utcOffset=900', 'utcOffset=abc'])(
    '?%s → 400 VALIDATION_ERROR',
    async (query) => {
      const admin = await createTestAdmin();
      const res = await request(app).get(`/admin/bots?${query}`).set('Cookie', admin.cookie);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    },
  );
});

// ── users ────────────────────────────────────────────────────────────────────

describe('GET /admin/users', () => {
  let admin: TestPlayer;

  /** boss (the admin), then alice, bob, charlie: one a day, so the order is certain. */
  beforeEach(async () => {
    admin = await createTestAdmin('boss');
    for (const name of ['alice', 'bob', 'charlie']) await createTestPlayer(name);
    const start = Date.parse('2026-12-01T00:00:00Z');
    for (const [index, name] of ['boss', 'alice', 'bob', 'charlie'].entries()) {
      findStoredUser(name).createdAt = new Date(start + index * DAY_MS);
    }
  });

  const list = (query = '') => request(app).get(`/admin/users${query}`).set('Cookie', admin.cookie);
  const namesOf = (res: Response) =>
    res.body.users.map((user: { username: string }) => user.username);

  it('newest first, 20 a page by default, with the total', async () => {
    const res = await list();

    expect(res.status).toBe(200);
    expect(namesOf(res)).toEqual(['charlie', 'bob', 'alice', 'boss']);
    expect(res.body).toMatchObject({ total: 4, page: 1, pageSize: 20 });
  });

  it('a user: username, email, role, ban and creation time; no id', async () => {
    const res = await list();

    expect(res.body.users[0]).toEqual({
      username: 'charlie',
      email: 'charlie@example.com',
      role: 'user',
      banned: false,
      banReason: null,
      banExpires: null,
      createdAt: '2026-12-04T00:00:00.000Z',
    });
    expect(res.body.users[3]).toMatchObject({ username: 'boss', role: 'admin' });
    expect(JSON.stringify(res.body)).not.toContain(admin.playerId);
  });

  it('pages', async () => {
    const second = await list('?page=2&pageSize=3');

    expect(namesOf(second)).toEqual(['boss']);
    expect(second.body).toMatchObject({ total: 4, page: 2, pageSize: 3 });
    expect(namesOf(await list('?page=3&pageSize=3'))).toEqual([]);
  });

  it('search: part of the username, any case; total counts the matches', async () => {
    const res = await list('?search=LI');

    expect(namesOf(res)).toEqual(['charlie', 'alice']);
    expect(res.body.total).toBe(2);
    expect(namesOf(await list('?search=nobody'))).toEqual([]);
  });

  it.each([
    '?pageSize=0',
    '?pageSize=101',
    '?page=0',
    '?page=10001',
    '?page=x',
    `?search=${'a'.repeat(101)}`,
  ])('%s → 400 VALIDATION_ERROR', async (query) => {
    const res = await list(query);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
  });
});

describe('POST /admin/users/:username/ban', () => {
  it('→ 200 { user } banned until the end date; their sessions end at once', async () => {
    const admin = await createTestAdmin();
    const alice = await createTestPlayer('alice');
    await createTestPlayer('bob');
    const before = Date.now();

    const res = await ban(admin, 'alice', { reason: 'cheating', days: 7 });

    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({
      username: 'alice',
      role: 'user',
      banned: true,
      banReason: 'cheating',
    });
    const expires = Date.parse(res.body.user.banExpires);
    expect(expires).toBeGreaterThanOrEqual(before + 7 * DAY_MS);
    expect(expires).toBeLessThan(Date.now() + 7 * DAY_MS + 1_000);
    expect(res.body.user).not.toHaveProperty('id');
    expect(sessionsOf(alice)).toEqual([]);
    expect(findStoredUser('bob').banned).toBe(false); // only alice
    await request(app).get('/me').set('Cookie', alice.cookie).expect(401);
  });

  it("the player's sign-in is refused with the reason and end date (403 BANNED_USER)", async () => {
    await signUpAndSignIn('alice');
    const admin = await createTestAdmin();
    const banned = await ban(admin, 'alice', { reason: 'cheating', days: 7 });
    const until = new Date(banned.body.user.banExpires).toLocaleDateString('en-GB', {
      day: 'numeric',
      month: 'short',
      year: 'numeric',
      timeZone: 'UTC',
    });

    const res = await signIn('alice');

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({
      code: 'BANNED_USER',
      message: `Your account is suspended until ${until}: cheating`,
    });
    expect(readCookies(res)).not.toContain('qc.session_token=');
  });

  it('the sign-in by email says so too: 403 BANNED_USER', async () => {
    await signUpAndSignIn('alice');
    const admin = await createTestAdmin();
    await ban(admin, 'alice', { reason: 'cheating' });

    const res = await request(app)
      .post('/api/auth/sign-in/email')
      .send({ email: 'alice@example.com', password: PASSWORD });

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({
      code: 'BANNED_USER',
      message: 'Your account is suspended: cheating',
    });
    expect(readCookies(res)).not.toContain('qc.session_token=');
  });

  it('a wrong password for a banned account is still just a wrong password (the ban stays private)', async () => {
    await signUpAndSignIn('alice');
    const admin = await createTestAdmin();
    await ban(admin, 'alice', { reason: 'cheating' });

    const byUsername = await request(app)
      .post('/api/auth/sign-in/username')
      .send({ username: 'alice', password: 'not-the-password' });
    const byEmail = await request(app)
      .post('/api/auth/sign-in/email')
      .send({ email: 'alice@example.com', password: 'not-the-password' });

    expect(byUsername.status).toBe(401);
    expect(byEmail.status).toBe(401);
    expect(JSON.stringify([byUsername.body, byEmail.body])).not.toContain('cheating');
  });

  it('without days: until an admin lifts it (no end date in the message)', async () => {
    await signUpAndSignIn('alice');
    const admin = await createTestAdmin();

    const res = await ban(admin, 'alice', { reason: 'abuse in chat' });

    expect(res.body.user).toMatchObject({ banned: true, banExpires: null });
    expect((await signIn('alice')).body.message).toBe('Your account is suspended: abuse in chat');
    moveClockBy(3650 * DAY_MS);
    expect((await signIn('alice')).status).toBe(403);
  });

  it('a ban that has run out is lifted at the next sign-in', async () => {
    await signUpAndSignIn('alice');
    const admin = await createTestAdmin();
    await ban(admin, 'alice', { reason: 'cheating', days: 1 });

    moveClockBy(DAY_MS + 60_000);
    const res = await signIn('alice');

    expect(res.status).toBe(200);
    expect(findStoredUser('alice')).toMatchObject({ banned: false });
  });

  it('the username in any case', async () => {
    const admin = await createTestAdmin();
    await createTestPlayer('alice');

    const res = await ban(admin, 'ALICE', { reason: 'cheating' });

    expect(res.status).toBe(200);
    expect(findStoredUser('alice').banned).toBe(true);
  });

  it('an unknown username → 404 USER_NOT_FOUND', async () => {
    const admin = await createTestAdmin();

    const res = await ban(admin, 'nobody', { reason: 'cheating' });

    expect(res.status).toBe(404);
    expect(res.body.error.code).toBe('USER_NOT_FOUND');
  });

  it('another admin, or yourself → 403 TARGET_IS_ADMIN, nothing changed', async () => {
    const admin = await createTestAdmin('boss');
    const other = await createTestAdmin('chief');

    for (const target of ['chief', 'boss']) {
      const res = await ban(admin, target, { reason: 'test' });
      expect(res.status).toBe(403);
      expect(res.body.error.code).toBe('TARGET_IS_ADMIN');
    }
    expect(findStoredUser('chief').banned).toBeFalsy();
    expect(sessionsOf(other)).toHaveLength(1);
  });

  it.each([
    ['no reason', {}],
    ['a blank reason', { reason: '   ' }],
    ['a reason over 200 characters', { reason: 'x'.repeat(201) }],
    ['0 days', { reason: 'r', days: 0 }],
    ['3651 days', { reason: 'r', days: 3651 }],
    ['half a day', { reason: 'r', days: 0.5 }],
    ['days as text', { reason: 'r', days: '7' }],
  ])('%s → 400 VALIDATION_ERROR, nobody banned', async (_case, body) => {
    const admin = await createTestAdmin();
    await createTestPlayer('alice');

    const res = await ban(admin, 'alice', body);

    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    expect(findStoredUser('alice').banned).toBeFalsy();
  });

  it('the reason is trimmed', async () => {
    const admin = await createTestAdmin();
    await createTestPlayer('alice');

    const res = await ban(admin, 'alice', { reason: '  cheating  ' });

    expect(res.body.user.banReason).toBe('cheating');
  });

  it('a username over 30 characters → 400', async () => {
    const admin = await createTestAdmin();

    const res = await ban(admin, 'a'.repeat(31), { reason: 'r' });

    expect(res.status).toBe(400);
  });
});

describe('POST /admin/users/:username/unban', () => {
  it('→ 200 { user } without the ban; the player can sign in again', async () => {
    await signUpAndSignIn('alice');
    const admin = await createTestAdmin();
    await ban(admin, 'alice', { reason: 'cheating', days: 7 });

    const res = await request(app).post('/admin/users/alice/unban').set('Cookie', admin.cookie);

    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({
      username: 'alice',
      banned: false,
      banReason: null,
      banExpires: null,
    });
    expect((await signIn('alice')).status).toBe(200);
  });

  it('unknown → 404, an admin → 403', async () => {
    const admin = await createTestAdmin();
    await createTestAdmin('chief');

    const unknown = await request(app)
      .post('/admin/users/nobody/unban')
      .set('Cookie', admin.cookie);
    const anAdmin = await request(app).post('/admin/users/chief/unban').set('Cookie', admin.cookie);

    expect(unknown.body.error.code).toBe('USER_NOT_FOUND');
    expect(anAdmin.body.error.code).toBe('TARGET_IS_ADMIN');
  });
});

describe('POST /admin/users/:username/end-sessions', () => {
  it('→ 204: signed out everywhere, not banned; others keep theirs', async () => {
    const admin = await createTestAdmin();
    const alice = await createTestPlayer('alice');
    const bob = await createTestPlayer('bob');

    const res = await request(app)
      .post('/admin/users/alice/end-sessions')
      .set('Cookie', admin.cookie);

    expect(res.status).toBe(204);
    expect(sessionsOf(alice)).toEqual([]);
    expect(sessionsOf(bob)).toHaveLength(1);
    expect(findStoredUser('alice').banned).toBeFalsy();
    await request(app).get('/me').set('Cookie', alice.cookie).expect(401);
  });

  it('the player can sign in again', async () => {
    await signUpAndSignIn('alice');
    const admin = await createTestAdmin();

    await request(app)
      .post('/admin/users/alice/end-sessions')
      .set('Cookie', admin.cookie)
      .expect(204);

    expect((await signIn('alice')).status).toBe(200);
  });

  it('unknown → 404, an admin → 403 (its sessions stay)', async () => {
    const admin = await createTestAdmin();
    const chief = await createTestAdmin('chief');

    const unknown = await request(app)
      .post('/admin/users/nobody/end-sessions')
      .set('Cookie', admin.cookie);
    const anAdmin = await request(app)
      .post('/admin/users/chief/end-sessions')
      .set('Cookie', admin.cookie);

    expect(unknown.body.error.code).toBe('USER_NOT_FOUND');
    expect(anAdmin.body.error.code).toBe('TARGET_IS_ADMIN');
    expect(sessionsOf(chief)).toHaveLength(1);
  });
});

describe('POST /admin/test-email (#134)', () => {
  const body = { to: 'someone@example.com', subject: 'Test', message: 'Hi' };

  it('without the email settings → 200, not sent', async () => {
    const admin = await createTestAdmin();
    const res = await request(app).post('/admin/test-email').set('Cookie', admin.cookie).send(body);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({ sent: false });
  });

  it('a player → 403 NOT_AN_ADMIN', async () => {
    const player = await createTestPlayer();
    const res = await request(app)
      .post('/admin/test-email')
      .set('Cookie', player.cookie)
      .send(body);

    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('NOT_AN_ADMIN');
  });

  it.each([
    ['to', { ...body, to: 'not-an-address' }],
    ['subject', { ...body, subject: ' ' }],
    ['message', { to: body.to, subject: body.subject }],
  ])('a wrong %s → 400 naming it', async (field, wrong) => {
    const admin = await createTestAdmin();
    const res = await request(app)
      .post('/admin/test-email')
      .set('Cookie', admin.cookie)
      .send(wrong);

    expect(res.status).toBe(400);
    expect(res.body.error.details).toEqual([expect.objectContaining({ path: field })]);
  });
});
