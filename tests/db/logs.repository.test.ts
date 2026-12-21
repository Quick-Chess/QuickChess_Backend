/**
 * The logs repository and the admin logs dashboard on a real Postgres (PGlite, #119, #120):
 * saving entries, the filters (time, level, service, search), paging, totals with response
 * times, the timeline, services, top problems and endpoints.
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
import type { LogEntry } from '../../src/lib/logger/types.js';
import * as repo from '../../src/repositories/logs.repository.js';
import * as dashboard from '../../src/services/logs-dashboard.service.js';
import { useTestDatabase, type TestDatabase } from '../support/test-database.js';

let database: TestDatabase;
beforeAll(async () => {
  database = await useTestDatabase();
}, 60_000);
beforeEach(async () => {
  await database.empty();
});
afterAll(async () => {
  await database.close();
});

const NOW = new Date('2026-12-21T12:00:00Z');
const MIN = 60_000;
const ago = (ms: number) => new Date(NOW.getTime() - ms);

function entry(
  loggedAt: Date,
  details: Partial<LogEntry['details']> & { data?: Record<string, unknown> } = {},
): LogEntry {
  return {
    loggedAt,
    details: {
      level: 'info',
      service: 'games',
      message: 'game started',
      context: {},
      data: {},
      ...details,
    },
  };
}

/** A completed HTTP request, as the request logger writes it. */
const request = (
  loggedAt: Date,
  url: string,
  statusCode: number,
  durationMs: number,
  method = 'GET',
) =>
  entry(loggedAt, {
    service: 'http',
    message: 'request completed',
    data: { method, url, status: statusCode, durationMs },
  });

const HOUR_RANGE = { from: ago(60 * MIN) };

describe('saving and listing', () => {
  it('saves entries and lists them newest first', async () => {
    await repo.insertLogs([entry(ago(3 * MIN)), entry(ago(2 * MIN), { message: 'second' })]);
    const rows = await repo.listLogs(HOUR_RANGE, { limit: 10 });
    expect(rows.map((r) => r.details.message)).toEqual(['second', 'game started']);
  });

  it('filters by time range, level (error includes fatal), service and search', async () => {
    await repo.insertLogs([
      entry(ago(90 * MIN), { message: 'too old' }),
      entry(ago(5 * MIN), { level: 'warn', message: 'slow move' }),
      entry(ago(4 * MIN), { level: 'error', service: 'db', message: 'Connection LOST' }),
      entry(ago(3 * MIN), { level: 'fatal', service: 'db', message: 'gave up' }),
      entry(ago(2 * MIN), { service: 'auth', message: 'logged in', context: { userId: 'u1' } }),
    ]);
    const messages = async (filters: Partial<repo.LogFilters>) =>
      (await repo.listLogs({ ...HOUR_RANGE, ...filters }, { limit: 50 })).map(
        (r) => r.details.message,
      );

    expect(await messages({})).toHaveLength(4);
    expect(await messages({ to: ago(3 * MIN) })).toEqual(['Connection LOST', 'slow move']);
    expect(await messages({ level: 'error' })).toEqual(['gave up', 'Connection LOST']);
    expect(await messages({ level: 'warn' })).toEqual(['slow move']);
    expect(await messages({ level: 'info' })).toEqual(['logged in']);
    expect(await messages({ service: 'db' })).toEqual(['gave up', 'Connection LOST']);
    expect(await messages({ search: 'connection lost' })).toEqual(['Connection LOST']); // any case
    expect(await messages({ search: 'u1' })).toEqual(['logged in']); // searches all details
  });

  it('pages with "before" (an entry id) and a limit', async () => {
    // Saved in the order they happened, as the logger does: m5 oldest, m1 newest.
    await repo.insertLogs([5, 4, 3, 2, 1].map((n) => entry(ago(n * MIN), { message: `m${n}` })));
    const first = await repo.listLogs(HOUR_RANGE, { limit: 2 });
    const second = await repo.listLogs(HOUR_RANGE, { limit: 2, before: first.at(-1)!.id });
    expect(first.map((r) => r.details.message)).toEqual(['m1', 'm2']);
    expect(second.map((r) => r.details.message)).toEqual(['m3', 'm4']);
  });
});

describe('summaries', () => {
  beforeEach(async () => {
    await repo.insertLogs([
      request(ago(10 * MIN), '/games/eXGVAqYv/join?x=1', 200, 10, 'POST'),
      request(ago(9 * MIN), '/games/Zz9Yy8Xx/join', 409, 30, 'POST'),
      request(ago(8 * MIN), '/me', 200, 5),
      request(ago(7 * MIN), '/me', 500, 100),
      entry(ago(6 * MIN), {
        level: 'warn',
        service: 'ws',
        message: 'rate limited',
        data: { code: 'RATE_LIMITED' },
      }),
      entry(ago(5 * MIN), {
        level: 'warn',
        service: 'ws',
        message: 'rate limited',
        data: { code: 'RATE_LIMITED' },
      }),
      entry(ago(4 * MIN), { level: 'error', service: 'db', message: 'query failed' }),
      entry(ago(3 * MIN), { context: { userId: 'u1' } }),
      entry(ago(2 * MIN), { context: { userId: 'u2' } }),
      entry(ago(1 * MIN), { context: { userId: 'u1' } }),
    ]);
  });

  it('totals: entries, warnings, errors, requests, p95 and distinct players', async () => {
    const totals = await repo.countTotals(HOUR_RANGE);
    expect(totals).toMatchObject({ entries: 10, warnings: 2, errors: 1, requests: 4, players: 2 });
    // 95th percentile of 5, 10, 30 and 100 ms, interpolated like Postgres: 30 + 0.85 × 70.
    expect(totals.p95).toBeCloseTo(89.5);
  });

  it('timeline: counts per step from the start; empty steps are not returned', async () => {
    const steps = await repo.countByTime(HOUR_RANGE, 5 * 60);
    const byBucket = Object.fromEntries(steps.map((s) => [s.bucket, s]));
    // 10 entries between 10 and 1 minutes ago: buckets 10 (50–55 min) and 11 (55–60 min).
    expect(Object.keys(byBucket).sort()).toEqual(['10', '11']);
    expect(byBucket[10]).toMatchObject({ info: 4, warn: 1, error: 0 });
    expect(byBucket[11]).toMatchObject({ info: 3, warn: 1, error: 1 });
    expect(byBucket[10]!.p50).toBeCloseTo(20);
  });

  it('services: totals, warnings and errors per service, busiest first', async () => {
    const services = await repo.countByService(HOUR_RANGE);
    expect(services[0]).toMatchObject({ service: 'http', total: 4 });
    expect(services.find((s) => s.service === 'ws')).toMatchObject({
      total: 2,
      warnings: 2,
      errors: 0,
    });
    expect(services.find((s) => s.service === 'db')).toMatchObject({ total: 1, errors: 1 });
  });

  it('problems: errors before warnings, grouped, with their code and last time', async () => {
    const problems = await repo.listProblems(HOUR_RANGE);
    expect(problems.map((p) => [p.level, p.message, p.total, p.code])).toEqual([
      ['error', 'query failed', 1, null],
      ['warn', 'rate limited', 2, 'RATE_LIMITED'],
    ]);
    expect(new Date(problems[1]!.lastTime).getTime()).toBe(ago(5 * MIN).getTime());
  });

  it('endpoints: game ids folded into :id, query strings dropped, failures counted', async () => {
    const endpoints = await repo.listEndpoints(HOUR_RANGE);
    expect(endpoints.map((e) => [e.method, e.endpoint, e.total, e.failed])).toEqual(
      expect.arrayContaining([
        ['POST', '/games/:id/join', 2, 1],
        ['GET', '/me', 2, 1],
      ]),
    );
  });
});

describe('the admin dashboard service', () => {
  beforeEach(() => {
    jest.useFakeTimers({ now: NOW, doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('lists a page and says whether there are more', async () => {
    await repo.insertLogs([3, 2, 1].map((n) => entry(ago(n * MIN), { message: `m${n}` })));
    const page = await dashboard.listLogs({ range: '1h', utcOffset: 0 }, { limit: 2 });
    expect(page.entries.map((e) => e.details.message)).toEqual(['m1', 'm2']);
    expect(page.hasMore).toBe(true);
    const last = await dashboard.listLogs(
      { range: '1h', utcOffset: 0 },
      { limit: 2, before: page.entries[1]!.id },
    );
    expect(last).toMatchObject({ hasMore: false });
    expect(last.entries).toHaveLength(1);
  });

  it.each([
    ['1h', 120, 30],
    ['24h', 3600, 24],
    ['7d', 21600, 28],
    ['30d', 86400, 30],
  ] as const)(
    'summary for %s: every step filled, ending with the current one',
    async (range, step, count) => {
      await repo.insertLogs([entry(ago(MIN), { level: 'warn' }), entry(ago(2 * 24 * 60 * MIN))]);
      const summary = await dashboard.getLogsSummary({ range, utcOffset: 0 });
      expect(summary.bucketSeconds).toBe(step);
      expect(summary.timeline).toHaveLength(count);
      const last = summary.timeline.at(-1)!;
      expect(last.time.getTime()).toBeLessThanOrEqual(NOW.getTime());
      expect(last.time.getTime() + step * 1000).toBeGreaterThan(NOW.getTime());
      // The warning a minute ago is in exactly one step (the clock sits on a step boundary).
      expect(summary.timeline.reduce((sum, s) => sum + s.warn, 0)).toBe(1);
      expect(
        summary.timeline.filter((s) => s.warn + s.info + s.error === 0).length,
      ).toBeGreaterThan(0);
    },
  );

  it('compares with the period before, and lists every service even when one is selected', async () => {
    await repo.insertLogs([
      entry(ago(30 * MIN), { service: 'db' }),
      entry(ago(90 * MIN), { service: 'db' }), // the previous hour
      entry(ago(20 * MIN), { service: 'auth' }),
    ]);
    const summary = await dashboard.getLogsSummary({ range: '1h', service: 'db', utcOffset: 0 });
    expect(summary.totals.entries).toBe(1);
    expect(summary.previousTotals.entries).toBe(1);
    expect(summary.services.map((s) => s.service).sort()).toEqual(['auth', 'db']);
  });

  it('days follow the viewer’s clock (India)', async () => {
    const summary = await dashboard.getLogsSummary({ range: '30d', utcOffset: 330 });
    const last = summary.timeline.at(-1)!.time;
    expect(last.toISOString()).toBe('2026-12-20T18:30:00.000Z'); // midnight, 21 Dec in India
  });
});
