/**
 * How this server is doing, for the Insights page (GitHub issue #106): version, uptime, Node,
 * memory, event-loop delay and the database's answer time.
 */
import { readFileSync } from 'node:fs';
import { monitorEventLoopDelay, type IntervalHistogram } from 'node:perf_hooks';
import { env } from '../../config/env.js';
import { checkDatabaseConnection } from '../../db/client.js';

const DATABASE_TIMEOUT_MS = 2_500;
const MB = 1024 * 1024;
const NS_PER_MS = 1e6;

// src/services/insights/ and dist/services/insights/ are both three folders below package.json.
const packageVersion = (() => {
  try {
    const json: unknown = JSON.parse(
      readFileSync(new URL('../../../package.json', import.meta.url), 'utf8'),
    );
    const version = (json as { version?: unknown }).version;
    return typeof version === 'string' ? version : 'unknown';
  } catch {
    return 'unknown';
  }
})();

// ── Event-loop delay: how late timers run, i.e. how busy the server is ─────────

let histogram: IntervalHistogram | undefined;
let lastWindow = { p50Ms: 0, p99Ms: 0, maxMs: 0 };
let windowTimer: NodeJS.Timeout | undefined;

/** Starts measuring (server.ts). Each minute's numbers replace the previous minute's. */
export function startEventLoopMonitor(): void {
  if (histogram) return;
  histogram = monitorEventLoopDelay({ resolution: 20 });
  histogram.enable();
  windowTimer = setInterval(() => {
    lastWindow = readHistogram();
    histogram?.reset();
  }, 60_000);
  windowTimer.unref();
}

export function stopEventLoopMonitor(): void {
  clearInterval(windowTimer);
  histogram?.disable();
  histogram = undefined;
}

function readHistogram() {
  if (!histogram || histogram.count === 0) return { p50Ms: 0, p99Ms: 0, maxMs: 0 };
  return {
    p50Ms: histogram.percentile(50) / NS_PER_MS,
    p99Ms: histogram.percentile(99) / NS_PER_MS,
    maxMs: histogram.max / NS_PER_MS,
  };
}

/** The last full minute, or the current one right after the start. */
export function readEventLoopDelay(): { p50Ms: number; p99Ms: number; maxMs: number } {
  return lastWindow.p99Ms > 0 ? lastWindow : readHistogram();
}

// ── Database ───────────────────────────────────────────────────────────────────

let pingDatabase = () => checkDatabaseConnection(DATABASE_TIMEOUT_MS);

/** Replace the database check (tests: no database). */
export function setDatabasePing(ping: () => Promise<void>): void {
  pingDatabase = ping;
}

export interface DatabaseHealth {
  status: 'up' | 'down';
  /** How long `select 1` took; null when it failed. */
  queryMs: number | null;
}

export async function checkDatabase(): Promise<DatabaseHealth> {
  const start = performance.now();
  try {
    await pingDatabase();
    return { status: 'up', queryMs: Math.round((performance.now() - start) * 10) / 10 };
  } catch {
    return { status: 'down', queryMs: null };
  }
}

// ── The process ──────────────────────────────────────────────────────────────

export interface ProcessHealth {
  version: string;
  commit: string | null;
  nodeVersion: string;
  startedAt: string;
  uptimeSeconds: number;
  memory: { rssMb: number; heapUsedMb: number; heapTotalMb: number };
  eventLoopDelayMs: { p50: number; p99: number; max: number };
}

export function readProcessHealth(now = Date.now()): ProcessHealth {
  const memory = process.memoryUsage();
  const uptime = process.uptime();
  const delay = readEventLoopDelay();
  const round = (n: number) => Math.round(n * 10) / 10;
  return {
    version: packageVersion,
    commit: env.GIT_COMMIT ?? null,
    nodeVersion: process.version,
    startedAt: new Date(now - uptime * 1000).toISOString(),
    uptimeSeconds: Math.round(uptime),
    memory: {
      rssMb: Math.round(memory.rss / MB),
      heapUsedMb: Math.round(memory.heapUsed / MB),
      heapTotalMb: Math.round(memory.heapTotal / MB),
    },
    eventLoopDelayMs: { p50: round(delay.p50Ms), p99: round(delay.p99Ms), max: round(delay.maxMs) },
  };
}
