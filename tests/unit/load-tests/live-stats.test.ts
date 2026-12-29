/**
 * The live dashboard's numbers (GitHub issue #264, load-tests/lib/live-stats.ts): k6's JSON
 * lines, buckets, percentiles, breakdowns by tag, the server's numbers and the events.
 */
import { describe, expect, it } from '@jest/globals';
import {
  dashboardUrls,
  isEveryNetwork,
  LiveStats,
  parseK6Line,
  parseThreshold,
  percentile,
  serverEvents,
  serverSample,
  trendStats,
  type K6Line,
  type ServerSample,
} from '../../../load-tests/lib/live-stats.js';

const T0 = Date.parse('2026-12-29T16:00:00.000Z');

const metricLine = (name: string, type: string, thresholds: string[] = []) =>
  JSON.stringify({
    type: 'Metric',
    data: { name, type, contains: 'time', thresholds, submetrics: null },
    metric: name,
  });

const pointLine = (metric: string, at: number, value: number, tags: Record<string, string> = {}) =>
  JSON.stringify({
    metric,
    type: 'Point',
    data: { time: new Date(at).toISOString(), value, tags: { scenario: 'default', ...tags } },
  });

function feed(stats: LiveStats, ...lines: string[]): void {
  for (const line of lines) {
    const parsed = parseK6Line(line);
    if (parsed) stats.addLine(parsed);
  }
}

describe('parseK6Line', () => {
  it('reads a point: metric, time in ms, value, tags', () => {
    expect(parseK6Line(pointLine('move_round_trip', T0 + 1500, 12.5, { action: 'move' }))).toEqual({
      kind: 'point',
      point: {
        metric: 'move_round_trip',
        time: T0 + 1500,
        value: 12.5,
        tags: { scenario: 'default', action: 'move' },
      },
    });
  });

  it('reads k6’s own time format, with a time zone and nanoseconds', () => {
    const line =
      '{"metric":"vus","type":"Point","data":{"time":"2026-12-29T21:31:36.5005583+05:30","value":3,"tags":{}}}';
    const parsed = parseK6Line(line) as Extract<K6Line, { kind: 'point' }>;
    expect(parsed.point.time).toBe(Date.parse('2026-12-29T16:01:36.500Z'));
  });

  it('reads a metric declaration with its thresholds', () => {
    expect(parseK6Line(metricLine('move_round_trip', 'trend', ['p(95)<150']))).toEqual({
      kind: 'metric',
      metric: {
        name: 'move_round_trip',
        type: 'trend',
        contains: 'time',
        thresholds: ['p(95)<150'],
      },
    });
  });

  it('reads thresholds set with abortOnFail, as k6 writes them', () => {
    const line = JSON.stringify({
      type: 'Metric',
      metric: 'failed_actions',
      data: {
        name: 'failed_actions',
        type: 'rate',
        contains: 'default',
        thresholds: [
          { threshold: 'rate<0.01', abortOnFail: true, delayAbortEval: null },
          'count>0',
          { odd: 1 },
        ],
      },
    });
    expect(parseK6Line(line)).toMatchObject({ metric: { thresholds: ['rate<0.01', 'count>0'] } });
  });

  it.each([
    'time="..." level=info msg="hello" source=console',
    '### A: games between people (smoke): all thresholds passed',
    '{not json',
    '{"type":"Point","metric":"vus","data":{"time":"never","value":1}}',
    '{"type":"Point","metric":"vus","data":{"time":"2026-12-29T16:00:00Z","value":"many"}}',
    '{"type":"Other"}',
    '',
  ])('ignores anything else: %s', (line) => {
    expect(parseK6Line(line)).toBeUndefined();
  });
});

describe('percentile and trendStats', () => {
  const values = Array.from({ length: 100 }, (_, i) => i + 1); // 1 … 100

  it('nearest rank, like k6', () => {
    expect(percentile(values, 50)).toBe(50);
    expect(percentile(values, 95)).toBe(95);
    expect(percentile(values, 99)).toBe(99);
    expect(percentile(values, 100)).toBe(100);
    expect(percentile([7], 95)).toBe(7);
  });

  it('is NaN without values', () => {
    expect(percentile([], 50)).toBeNaN();
  });

  it('sorts first, whatever the order the values came in', () => {
    expect(trendStats([30, 10, 20])).toEqual({ p50: 20, p95: 30, p99: 30, max: 30, count: 3 });
  });
});

describe('LiveStats', () => {
  it('puts each point in its 5-second bucket', () => {
    const stats = new LiveStats(5000);
    feed(
      stats,
      metricLine('move_round_trip', 'trend'),
      pointLine('move_round_trip', T0 + 100, 10),
      pointLine('move_round_trip', T0 + 4999, 30),
      pointLine('move_round_trip', T0 + 5000, 50),
    );
    const buckets = stats.allBuckets();
    expect(buckets.map((b) => b.t)).toEqual([T0, T0 + 5000]);
    expect(buckets[0]!.trends.move_round_trip).toEqual({
      p50: 10,
      p95: 30,
      p99: 30,
      max: 30,
      count: 2,
    });
    expect(buckets[1]!.trends.move_round_trip!.count).toBe(1);
  });

  it('keeps buckets in time order, even when points arrive late', () => {
    const stats = new LiveStats(5000);
    feed(
      stats,
      metricLine('vus', 'gauge'),
      pointLine('vus', T0 + 12_000, 3),
      pointLine('vus', T0 + 1000, 1),
    );
    expect(stats.allBuckets().map((b) => b.t)).toEqual([T0, T0 + 10_000]);
  });

  it('counters add up, rates count fails of total, gauges keep the last value', () => {
    const stats = new LiveStats(5000);
    feed(
      stats,
      metricLine('games_played', 'counter'),
      metricLine('failed_actions', 'rate'),
      metricLine('vus', 'gauge'),
      pointLine('games_played', T0, 1),
      pointLine('games_played', T0 + 10, 2),
      pointLine('failed_actions', T0, 0),
      pointLine('failed_actions', T0, 1),
      pointLine('failed_actions', T0, 0),
      pointLine('failed_actions', T0, 0),
      pointLine('vus', T0, 4),
      pointLine('vus', T0 + 1000, 6),
    );
    const [bucket] = stats.allBuckets();
    expect(bucket!.counters.games_played).toBe(3);
    expect(bucket!.rates.failed_actions).toEqual({ fails: 1, total: 4 });
    expect(bucket!.gauges.vus).toBe(6);
  });

  it('breaks the chosen metrics down by their tag', () => {
    const stats = new LiveStats(5000);
    feed(
      stats,
      metricLine('failed_actions', 'rate'),
      metricLine('refused', 'counter'),
      metricLine('app_errors', 'counter'),
      metricLine('bot_answer', 'trend'),
      metricLine('http_req_duration', 'trend'),
      pointLine('failed_actions', T0, 1, { action: 'move' }),
      pointLine('failed_actions', T0, 0, { action: 'move' }),
      pointLine('failed_actions', T0, 0, { action: 'sign_in' }),
      pointLine('refused', T0, 1, { reason: 'TOO_MANY_BOT_GAMES' }),
      pointLine('refused', T0, 1, { reason: 'TOO_MANY_BOT_GAMES' }),
      pointLine('app_errors', T0, 1, { code: 'RATE_LIMITED' }),
      pointLine('bot_answer', T0, 400, { level: '1' }),
      pointLine('bot_answer', T0, 1900, { level: '8' }),
      pointLine('http_req_duration', T0, 80, { name: 'POST /games' }),
      pointLine('http_req_duration', T0, 20, { name: 'GET /me/game' }),
    );
    const totals = stats.totals();
    expect(totals.ratesBy.failed_actions).toEqual({
      move: { fails: 1, total: 2 },
      sign_in: { fails: 0, total: 1 },
    });
    expect(totals.countsBy.refused).toEqual({ TOO_MANY_BOT_GAMES: 2 });
    expect(totals.countsBy.app_errors).toEqual({ RATE_LIMITED: 1 });
    expect(totals.trendsBy.bot_answer!['8']!.p95).toBe(1900);
    expect(Object.keys(totals.trendsBy.http_req_duration!)).toEqual([
      'POST /games',
      'GET /me/game',
    ]);
  });

  it('does not break down a point without its tag', () => {
    const stats = new LiveStats(5000);
    feed(stats, metricLine('refused', 'counter'), pointLine('refused', T0, 1));
    expect(stats.totals().counters.refused).toBe(1);
    expect(stats.totals().countsBy.refused).toBeUndefined();
  });

  it('the totals cover the whole run, from its first point', () => {
    const stats = new LiveStats(5000);
    feed(
      stats,
      metricLine('move_round_trip', 'trend'),
      pointLine('move_round_trip', T0 + 2000, 10),
      pointLine('move_round_trip', T0 + 60_000, 90),
    );
    const totals = stats.totals();
    expect(totals.t).toBe(T0 + 2000);
    expect(totals.trends.move_round_trip).toMatchObject({ count: 2, max: 90 });
  });

  it('gives each changed bucket once, and again only when it changes', () => {
    const stats = new LiveStats(5000);
    feed(
      stats,
      metricLine('vus', 'gauge'),
      pointLine('vus', T0, 1),
      pointLine('vus', T0 + 6000, 2),
    );
    expect(stats.changedBuckets().map((b) => b.t)).toEqual([T0, T0 + 5000]);
    expect(stats.changedBuckets()).toEqual([]);
    feed(stats, pointLine('vus', T0 + 7000, 3));
    expect(stats.changedBuckets().map((b) => b.t)).toEqual([T0 + 5000]);
  });

  it('counts a point of an undeclared metric as a counter', () => {
    const stats = new LiveStats(5000);
    feed(stats, pointLine('mystery', T0, 2), pointLine('mystery', T0, 3));
    expect(stats.totals().counters.mystery).toBe(5);
  });

  it('lists the thresholds k6 declared', () => {
    const stats = new LiveStats(5000);
    feed(
      stats,
      metricLine('move_round_trip', 'trend', ['p(95)<150']),
      metricLine('vus', 'gauge'),
      metricLine('failed_actions', 'rate', ['rate<0.01']),
    );
    expect(stats.thresholds()).toEqual({
      move_round_trip: ['p(95)<150'],
      failed_actions: ['rate<0.01'],
    });
  });

  it('is empty before any point', () => {
    const stats = new LiveStats();
    expect(stats.allBuckets()).toEqual([]);
    expect(stats.totals()).toMatchObject({ t: 0, trends: {}, counters: {} });
  });
});

describe('parseThreshold', () => {
  it.each([
    ['p(95)<150', { stat: 'p95', limit: 150, below: true }],
    ['p(99) <= 3000', { stat: 'p99', limit: 3000, below: true }],
    ['med<50', { stat: 'p50', limit: 50, below: true }],
    ['rate<0.01', { stat: 'rate', limit: 0.01, below: true }],
    ['count>0', { stat: 'count', limit: 0, below: false }],
    ['max<2000', { stat: 'max', limit: 2000, below: true }],
  ])('%s', (expression, expected) => {
    expect(parseThreshold(expression)).toEqual(expected);
  });

  it.each(['p(90)<100', 'avg<10', 'p(95)', 'rate<abc', ''])('does not draw "%s"', (expression) => {
    expect(parseThreshold(expression)).toBeUndefined();
  });
});

describe('serverSample', () => {
  const SUMMARY = {
    players: { online: 12 },
    games: { live: 5, waiting: 1 },
    server: {
      uptimeSeconds: 600,
      memory: { rssMb: 180, heapUsedMb: 90 },
      eventLoopDelayMs: { p50: 10.5, p99: 40.2, max: 120 },
      database: { status: 'up', queryMs: 3.1 },
      connections: 10,
      traffic: {
        requestsPerMinute: 300,
        responseMs: { p95: 85 },
        serverErrorRate: 0.002,
        rateLimitedLastHour: 4,
      },
      machine: {
        cores: 2,
        cpuPercent: { process: 35.5, machine: 61.2 },
        loadAverage: [1.4, 1.1, 0.9],
        memoryMb: { total: 913, available: 250, swapTotal: 2048, swapUsed: 120 },
      },
    },
  };

  it('takes what the dashboard draws', () => {
    expect(serverSample(T0, 42, SUMMARY)).toEqual({
      t: T0,
      answerMs: 42,
      ok: true,
      uptimeSeconds: 600,
      cpuProcess: 35.5,
      cpuMachine: 61.2,
      loadAverage1m: 1.4,
      memoryAvailableMb: 250,
      memoryTotalMb: 913,
      swapUsedMb: 120,
      rssMb: 180,
      heapUsedMb: 90,
      eventLoopP50Ms: 10.5,
      eventLoopP99Ms: 40.2,
      eventLoopMaxMs: 120,
      databaseMs: 3.1,
      databaseUp: true,
      connections: 10,
      liveGames: 5,
      waitingGames: 1,
      playersOnline: 12,
      requestsPerMinute: 300,
      serverP95Ms: 85,
      serverErrorRate: 0.002,
      rateLimitedLastHour: 4,
    });
  });

  it('works with a server without the machine numbers (before #262)', () => {
    const { machine: _machine, ...older } = SUMMARY.server;
    const sample = serverSample(T0, 42, { ...SUMMARY, server: older });
    expect(sample).toMatchObject({
      cpuMachine: null,
      cpuProcess: null,
      swapUsedMb: null,
      rssMb: 180,
    });
    expect(sample.memoryAvailableMb).toBeUndefined();
  });

  it('works with an empty answer', () => {
    expect(serverSample(T0, 5, {})).toMatchObject({ t: T0, ok: true, answerMs: 5 });
  });
});

describe('serverEvents', () => {
  const ok = (t: number, fields: Partial<ServerSample> = {}): ServerSample => ({
    t,
    answerMs: 20,
    ok: true,
    uptimeSeconds: 1000 + t / 1000,
    cpuMachine: 20,
    memoryAvailableMb: 400,
    swapUsedMb: 100,
    databaseUp: true,
    ...fields,
  });
  const down = (t: number): ServerSample => ({ t, answerMs: null, ok: false });
  const texts = (before: ServerSample | undefined, after: ServerSample) =>
    serverEvents(before, after).map((event) => `${event.level}: ${event.text}`);

  it('nothing when all is well', () => {
    expect(texts(ok(0), ok(10_000))).toEqual([]);
    expect(texts(undefined, ok(0))).toEqual([]);
  });

  it('a restart: the uptime went back', () => {
    expect(texts(ok(0, { uptimeSeconds: 900 }), ok(10_000, { uptimeSeconds: 4 }))).toEqual([
      'critical: The server restarted (up 4 s): every live game was lost',
    ]);
  });

  it('not answering, once, then answering again', () => {
    expect(texts(ok(0), down(10_000))).toEqual(['critical: The server did not answer']);
    expect(texts(down(10_000), down(20_000))).toEqual([]);
    expect(texts(down(20_000), ok(30_000))).toEqual(['info: The server answers again']);
  });

  it('a restart while it was not answering is not compared with the failed reading', () => {
    expect(texts(down(10_000), ok(20_000, { uptimeSeconds: 3 }))).toEqual([
      'info: The server answers again',
    ]);
  });

  it('swap rising by 50 MB or more', () => {
    expect(texts(ok(0, { swapUsedMb: 100 }), ok(10_000, { swapUsedMb: 160 }))).toEqual([
      'warning: Swap use rose to 160 MB: memory is short',
    ]);
    expect(texts(ok(0, { swapUsedMb: 100 }), ok(10_000, { swapUsedMb: 140 }))).toEqual([]);
  });

  it('CPU reaching 90 %, once', () => {
    expect(texts(ok(0, { cpuMachine: 80 }), ok(10_000, { cpuMachine: 95 }))).toEqual([
      'warning: Server CPU at 95 %',
    ]);
    expect(texts(ok(0, { cpuMachine: 95 }), ok(10_000, { cpuMachine: 97 }))).toEqual([]);
  });

  it('memory under 100 MB, once', () => {
    expect(texts(ok(0, { memoryAvailableMb: 150 }), ok(10_000, { memoryAvailableMb: 80 }))).toEqual(
      ['warning: Only 80 MB of memory left on the server'],
    );
    expect(texts(ok(0, { memoryAvailableMb: 80 }), ok(10_000, { memoryAvailableMb: 70 }))).toEqual(
      [],
    );
  });

  it('the database going down, once', () => {
    expect(texts(ok(0), ok(10_000, { databaseUp: false }))).toEqual([
      'critical: The database is not answering',
    ]);
    expect(texts(ok(0, { databaseUp: false }), ok(10_000, { databaseUp: false }))).toEqual([]);
  });
});

describe('dashboardUrls (#269)', () => {
  const interfaces = {
    'Wi-Fi': [
      { address: 'fe80::1', family: 'IPv6', internal: false },
      { address: '192.168.1.3', family: 'IPv4', internal: false },
    ],
    Ethernet: [{ address: '10.0.0.7', family: 4, internal: false }],
    Loopback: [{ address: '127.0.0.1', family: 'IPv4', internal: true }],
    Down: undefined,
  };

  it('this computer only, by default', () => {
    expect(dashboardUrls('127.0.0.1', 5680, interfaces)).toEqual(['http://127.0.0.1:5680']);
  });

  it('every network: this computer, then each IPv4 address on the network', () => {
    expect(dashboardUrls('0.0.0.0', 5680, interfaces)).toEqual([
      'http://127.0.0.1:5680',
      'http://192.168.1.3:5680',
      'http://10.0.0.7:5680',
    ]);
  });

  it('one chosen address, IPv6 in brackets', () => {
    expect(dashboardUrls('192.168.1.3', 5681, interfaces)).toEqual(['http://192.168.1.3:5681']);
    expect(dashboardUrls('::1', 5680, interfaces)).toEqual(['http://[::1]:5680']);
  });

  it('no network: only this computer', () => {
    expect(dashboardUrls('::', 5680, {})).toEqual(['http://127.0.0.1:5680']);
  });

  it('isEveryNetwork', () => {
    expect(isEveryNetwork('0.0.0.0')).toBe(true);
    expect(isEveryNetwork('::')).toBe(true);
    expect(isEveryNetwork('127.0.0.1')).toBe(false);
  });
});
