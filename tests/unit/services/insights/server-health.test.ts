/**
 * Server health for Insights (#106, #120): the database check, the process numbers, and the
 * event-loop delay measured per minute.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { readFileSync } from 'node:fs';
import {
  checkDatabase,
  readEventLoopDelay,
  readProcessHealth,
  setDatabasePing,
  startEventLoopMonitor,
  stopEventLoopMonitor,
} from '../../../../src/services/insights/server-health.js';

const pkg = JSON.parse(
  readFileSync(new URL('../../../../package.json', import.meta.url), 'utf8'),
) as {
  version: string;
};

afterEach(() => {
  stopEventLoopMonitor();
  jest.useRealTimers();
});

/** Blocks the event loop for about `ms` (so the monitor has something to measure). */
function busy(ms: number) {
  const until = performance.now() + ms;
  while (performance.now() < until) {
    // busy on purpose
  }
}
const tick = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

describe('database check', () => {
  it('up: how long the query took, rounded to 0.1 ms', async () => {
    setDatabasePing(async () => {
      await tick(30);
    });
    const health = await checkDatabase();
    expect(health.status).toBe('up');
    expect(health.queryMs).toBeGreaterThanOrEqual(20);
    // (Wide margins: timers fire late, sometimes a little early, on a busy machine.)
    expect(Number.isInteger(health.queryMs! * 10)).toBe(true);
  });

  it('down (an error or a timeout): no time', async () => {
    setDatabasePing(async () => {
      throw new Error('database did not answer within 2500 ms');
    });
    expect(await checkDatabase()).toEqual({ status: 'down', queryMs: null });
  });
});

describe('process', () => {
  it('version from package.json, Node version, uptime, start time, memory in MB', () => {
    const now = Date.parse('2026-12-21T12:00:00Z');
    const health = readProcessHealth(now);
    expect(health.version).toBe(pkg.version);
    expect(health.commit).toBeNull(); // GIT_COMMIT isn't set in tests
    expect(health.nodeVersion).toBe(process.version);
    expect(Date.parse(health.startedAt)).toBeCloseTo(now - process.uptime() * 1000, -3);
    expect(health.uptimeSeconds).toBe(Math.round(process.uptime()));
    expect(health.memory.rssMb).toBeGreaterThan(0);
    expect(health.memory.heapUsedMb).toBeLessThanOrEqual(health.memory.heapTotalMb);
  });
});

describe('event-loop delay', () => {
  it('nothing measured: zeros', () => {
    expect(readEventLoopDelay()).toEqual({ p50Ms: 0, p99Ms: 0, maxMs: 0 });
    expect(readProcessHealth().eventLoopDelayMs).toEqual({ p50: 0, p99: 0, max: 0 });
  });

  it('measures how late timers run; starting twice keeps one monitor', async () => {
    startEventLoopMonitor();
    startEventLoopMonitor();
    for (let i = 0; i < 5; i++) {
      busy(60);
      await tick(25);
    }
    const delay = readEventLoopDelay();
    expect(delay.maxMs).toBeGreaterThan(20);
    expect(delay.p99Ms).toBeGreaterThanOrEqual(delay.p50Ms);
  });

  it('reports the last full minute once one has passed, then starts a fresh one', async () => {
    jest.useFakeTimers({
      doNotFake: ['setTimeout', 'nextTick', 'setImmediate', 'performance', 'hrtime', 'Date'],
    });
    startEventLoopMonitor();
    for (let i = 0; i < 5; i++) {
      busy(60);
      await tick(25);
    }
    jest.advanceTimersByTime(60_000); // the minute closes
    const minute = readEventLoopDelay();
    expect(minute.maxMs).toBeGreaterThan(20);
    await tick(30); // a quiet moment in the new minute doesn't hide the last one
    expect(readEventLoopDelay()).toEqual(minute);
  });

  it('stopping clears the monitor', async () => {
    startEventLoopMonitor();
    busy(20);
    await tick(25);
    stopEventLoopMonitor();
    stopEventLoopMonitor(); // twice is fine
    expect(() => readEventLoopDelay()).not.toThrow();
  });
});

describe('when loading the module', () => {
  // A fresh copy of the module for each test (the version is read once, when it loads).
  beforeEach(() => {
    jest.resetModules();
  });

  it('an unreadable package.json gives the version "unknown"', async () => {
    jest.unstable_mockModule('node:fs', () => ({
      readFileSync: () => {
        throw new Error('ENOENT');
      },
    }));
    const fresh = await import('../../../../src/services/insights/server-health.js');
    expect(fresh.readProcessHealth().version).toBe('unknown');
  });

  it('a package.json without a version gives "unknown"', async () => {
    jest.unstable_mockModule('node:fs', () => ({ readFileSync: () => '{"name":"x"}' }));
    const fresh = await import('../../../../src/services/insights/server-health.js');
    expect(fresh.readProcessHealth().version).toBe('unknown');
  });

  it('the deployed commit (GIT_COMMIT) is reported', async () => {
    const { env } = await import('../../../../src/config/env.js');
    jest.unstable_mockModule('../../../../src/config/env.js', () => ({
      env: { ...env, GIT_COMMIT: 'abc1234' },
    }));
    const fresh = await import('../../../../src/services/insights/server-health.js');
    expect(fresh.readProcessHealth().commit).toBe('abc1234');
  });
});
