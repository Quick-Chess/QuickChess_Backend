/**
 * GET /admin/logs and /admin/logs/summary end to end (#120): the HTTP layer, validation and the
 * real log queries on an in-process Postgres (PGlite).
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { createApp } from '../../src/app.js';
import { createAdminToken } from '../../src/lib/auth/tokens.js';
import { insertLogs } from '../../src/repositories/logs.repository.js';
import { clearAdmins, memoryAdminUsersRepository } from '../support/memory-repositories.js';
import { request } from '../support/request.js';
import { useTestDatabase, type TestDatabase } from '../support/test-database.js';

const app = createApp();
let database: TestDatabase;
let cookie: string;

beforeAll(async () => {
  database = await useTestDatabase();
}, 60_000);
beforeEach(async () => {
  await database.empty();
  clearAdmins();
  await memoryAdminUsersRepository.createAdmin({
    username: 'boss',
    email: 'boss@example.com',
    passwordHash: 'x',
  });
  const admin = await memoryAdminUsersRepository.findAdminByLogin('boss');
  cookie = `qc_admin=${await createAdminToken(admin!.id)}`;
  const now = Date.now();
  await insertLogs(
    [5, 4, 3, 2, 1].map((minutes) => ({
      loggedAt: new Date(now - minutes * 60_000),
      details: {
        level: minutes === 2 ? ('error' as const) : ('info' as const),
        service: minutes === 2 ? 'db' : 'games',
        message: `entry ${minutes}`,
        context: {},
        data: {},
      },
    })),
  );
});
afterAll(async () => {
  await database.close();
});

describe('admin logs over HTTP', () => {
  it('lists entries newest first, by page', async () => {
    const first = await request(app).get('/admin/logs?range=1h&limit=2').set('Cookie', cookie);
    expect(first.status).toBe(200);
    expect(
      first.body.entries.map((e: { details: { message: string } }) => e.details.message),
    ).toEqual(['entry 1', 'entry 2']);
    expect(first.body.hasMore).toBe(true);

    const before = first.body.entries[1].id;
    const second = await request(app)
      .get(`/admin/logs?range=1h&limit=10&before=${before}`)
      .set('Cookie', cookie);
    expect(second.body).toMatchObject({ hasMore: false });
    expect(second.body.entries).toHaveLength(3);
  });

  it('filters by level and service', async () => {
    const res = await request(app).get('/admin/logs?level=error&service=db').set('Cookie', cookie);
    expect(
      res.body.entries.map((e: { details: { message: string } }) => e.details.message),
    ).toEqual(['entry 2']);
  });

  it('the summary: totals, a filled timeline, services and problems', async () => {
    const res = await request(app)
      .get('/admin/logs/summary?range=1h&utcOffset=330')
      .set('Cookie', cookie);
    expect(res.status).toBe(200);
    expect(res.body.totals).toMatchObject({ entries: 5, errors: 1 });
    expect(res.body.timeline).toHaveLength(30);
    expect(res.body.services.map((s: { service: string }) => s.service).sort()).toEqual([
      'db',
      'games',
    ]);
    expect(res.body.problems[0]).toMatchObject({ level: 'error', message: 'entry 2' });
  });

  it('bad filters → 400 VALIDATION_ERROR', async () => {
    for (const query of ['range=2y', 'limit=0', 'utcOffset=9999', 'before=-1']) {
      const res = await request(app).get(`/admin/logs?${query}`).set('Cookie', cookie);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('VALIDATION_ERROR');
    }
  });
});
