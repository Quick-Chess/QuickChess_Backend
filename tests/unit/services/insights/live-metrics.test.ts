import { beforeEach, describe, expect, it } from '@jest/globals';
import {
  APP_VERSIONS_WINDOW_MS,
  ONLINE_WINDOW_MS,
  clearLiveMetrics,
  percentile,
  readPlayerActivity,
  readTraffic,
  recentlySeenPlayerIds,
  recordPlayerSeen,
  recordRateLimited,
  recordRequest,
} from '../../../../src/services/insights/live-metrics.js';

const MINUTE = 60_000;
const NOW = Date.UTC(2026, 11, 21, 12, 0, 30);

beforeEach(() => clearLiveMetrics());

describe('percentile', () => {
  it('uses the nearest rank and is null without values', () => {
    const values = Array.from({ length: 100 }, (_, i) => i + 1);
    expect(percentile(values, 0.5)).toBe(50);
    expect(percentile(values, 0.95)).toBe(95);
    expect(percentile(values, 0.99)).toBe(99);
    expect(percentile([7], 0.99)).toBe(7);
    expect(percentile([], 0.5)).toBeNull();
  });
});

describe('readTraffic', () => {
  it('counts requests, errors and response times over the last 5 minutes', () => {
    for (let i = 1; i <= 8; i++) {
      recordRequest({ status: 200, durationMs: i * 10, client: 'website' }, NOW - MINUTE);
    }
    recordRequest({ status: 404, durationMs: 5, client: 'android' }, NOW);
    recordRequest({ status: 503, durationMs: 900, client: 'home-screen' }, NOW);

    const traffic = readTraffic(NOW);
    expect(traffic.requestsPerMinute).toBe(5); // 10 requests over the 2 minutes that passed
    expect(traffic.clientErrorRate).toBeCloseTo(0.1);
    expect(traffic.serverErrorRate).toBeCloseTo(0.1);
    expect(traffic.responseMs).toEqual({ p50: 40, p95: 900, p99: 900 });
    expect(traffic.requestsLastHourByClient).toEqual({ website: 8, 'home-screen': 1, android: 1 });
  });

  it('leaves minutes older than 5 out of the rates but keeps the hour', () => {
    recordRequest({ status: 500, durationMs: 10, client: 'website' }, NOW - 30 * MINUTE);
    const traffic = readTraffic(NOW);
    expect(traffic.serverErrorRate).toBeNull();
    expect(traffic.responseMs.p95).toBeNull();
    expect(traffic.requestsLastHourByClient.website).toBe(1);
    expect(traffic.perMinute).toHaveLength(60);
    expect(traffic.perMinute.reduce((sum, m) => sum + m.serverErrors, 0)).toBe(1);
  });

  it('forgets minutes older than an hour', () => {
    recordRequest({ status: 200, durationMs: 10, client: 'website' }, NOW - 61 * MINUTE);
    recordRequest({ status: 200, durationMs: 10, client: 'website' }, NOW);
    expect(readTraffic(NOW).requestsLastHourByClient.website).toBe(1);
  });

  it('counts 429 answers and refused WebSockets as rate limited, not as errors', () => {
    recordRequest({ status: 429, durationMs: 1, client: 'website' }, NOW);
    recordRateLimited(NOW);
    const traffic = readTraffic(NOW);
    expect(traffic.rateLimitedLastHour).toBe(2);
    expect(traffic.clientErrorRate).toBe(0);
  });
});

describe('players seen', () => {
  it('counts players online in the last 5 minutes, by client', () => {
    recordPlayerSeen('a', { client: 'website' }, NOW);
    recordPlayerSeen('b', { client: 'android', androidVersion: '1.0.5' }, NOW - 60_000);
    recordPlayerSeen('c', { client: 'home-screen' }, NOW - ONLINE_WINDOW_MS - 1);

    expect([...recentlySeenPlayerIds(NOW)].sort()).toEqual(['a', 'b']);
    expect(readPlayerActivity(NOW).onlineByClient).toEqual({
      website: 1,
      'home-screen': 0,
      android: 1,
    });
  });

  it('counts each player once, with their latest client', () => {
    recordPlayerSeen('a', { client: 'website' }, NOW - 1000);
    recordPlayerSeen('a', { client: 'android', androidVersion: '1.0.5' }, NOW);
    expect(readPlayerActivity(NOW).onlineByClient).toEqual({
      website: 0,
      'home-screen': 0,
      android: 1,
    });
  });

  it('lists the Android versions of the last 7 days, newest first, as counts only', () => {
    recordPlayerSeen('a', { client: 'android', androidVersion: '1.0.4' }, NOW);
    recordPlayerSeen('b', { client: 'android', androidVersion: '1.0.10' }, NOW);
    recordPlayerSeen('c', { client: 'android', androidVersion: '1.0.10' }, NOW);
    recordPlayerSeen(
      'd',
      { client: 'android', androidVersion: '0.9.0' },
      NOW - APP_VERSIONS_WINDOW_MS - 1,
    );

    expect(readPlayerActivity(NOW).androidVersions).toEqual([
      { version: '1.0.10', players: 2 },
      { version: '1.0.4', players: 1 },
    ]);
  });
});
