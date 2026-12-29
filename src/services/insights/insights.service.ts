/**
 * The Insights page's data (GitHub issue #106): GET /insights/summary and /insights/trends.
 *
 * Built from this server's memory (live games, connections, requests, players seen) and a few
 * indexed queries. Answers are cached (summary 10 s, trends 60 s per range), and callers that
 * arrive while one is being built wait for that one: many viewers cost one computation.
 *
 * Only counts, shares and timings: never a player's id, name or email.
 */
import { env } from '../../config/env.js';
import {
  BUCKET_SECONDS,
  getInsightSnapshotsRepository,
  getInsightsRepository,
  type ActivityBucket,
  type BucketSize,
  type InsightTotals,
} from '../../repositories/insights.repository.js';
import type { InsightSnapshotRow } from '../../db/schema/index.js';
import { playerIdsInGames, countPlayersInGames } from '../../websocket/connections.js';
import { gameManager } from '../game-manager.js';
import {
  readPlayerActivity,
  readTraffic,
  recentlySeenPlayerIds,
  type ClientKind,
  type TrafficNumbers,
} from './live-metrics.js';
import {
  checkDatabase,
  readProcessHealth,
  type DatabaseHealth,
  type ProcessHealth,
} from './server-health.js';
import { readMachineHealth, type MachineHealth } from './machine-health.js';

export const SUMMARY_CACHE_MS = 10_000;
export const TRENDS_CACHE_MS = 60_000;

const HOUR_MS = 3_600_000;
const DAY_MS = 24 * HOUR_MS;

// ── Summary ──────────────────────────────────────────────────────────────────

export interface InsightsSummary {
  generatedAt: string;
  players: {
    /** With a game open or calling the API in the last 5 minutes. */
    online: number;
    onlineByClient: Record<ClientKind, number>;
    inGames: number;
    accounts: InsightTotals['accounts'];
    active: InsightTotals['activePlayers'];
    returning7d: number;
  };
  games: {
    live: number;
    waiting: number;
    maxLiveGames: number;
    startedSinceServerStart: number;
    finishedSinceServerStart: number;
    started: InsightTotals['games'];
    results30d: InsightTotals['results30d'];
    endReasons30d: InsightTotals['endReasons30d'];
    length30d: InsightTotals['length30d'];
    /**
     * Share of the last 30 days' games that were rematches (0–1); null without games. Only games
     * from before GitHub issue #177 can be rematches, so it falls to 0 within 30 days of it.
     */
    rematchRate30d: number | null;
  };
  server: ProcessHealth & {
    /** CPU, memory and swap of the machine (#262): CPU since the previous summary. */
    machine: MachineHealth;
    database: DatabaseHealth;
    connections: number;
    traffic: TrafficNumbers;
  };
  apps: {
    requestsLastHourByClient: Record<ClientKind, number>;
    androidVersions: { version: string; players: number }[];
    minAndroidVersion: string | null;
  };
}

/** The live numbers shared by the summary and the snapshots. */
export function readLiveNumbers(now = Date.now()) {
  const live = gameManager.getLiveGameStats();
  const sockets = countPlayersInGames();
  const online = new Set([...recentlySeenPlayerIds(now), ...playerIdsInGames()]).size;
  return { live, sockets, online };
}

async function buildSummary(now: number): Promise<InsightsSummary> {
  const [totals, database] = await Promise.all([
    getInsightsRepository().getTotals(new Date(now)),
    checkDatabase(),
  ]);
  const { live, sockets, online } = readLiveNumbers(now);
  const activity = readPlayerActivity(now);
  const traffic = readTraffic(now);
  return {
    generatedAt: new Date(now).toISOString(),
    players: {
      online,
      onlineByClient: activity.onlineByClient,
      inGames: sockets.players,
      accounts: totals.accounts,
      active: totals.activePlayers,
      returning7d: totals.returningPlayers7d,
    },
    games: {
      live: live.active,
      waiting: live.waiting,
      maxLiveGames: live.maxLiveGames,
      startedSinceServerStart: live.startedSinceServerStart,
      finishedSinceServerStart: live.finishedSinceServerStart,
      started: totals.games,
      results30d: totals.results30d,
      endReasons30d: totals.endReasons30d,
      length30d: totals.length30d,
      rematchRate30d:
        totals.games.last30d === 0 ? null : totals.rematches30d / totals.games.last30d,
    },
    server: {
      ...readProcessHealth(now),
      machine: readMachineHealth(),
      database,
      connections: sockets.connections,
      traffic,
    },
    apps: {
      requestsLastHourByClient: traffic.requestsLastHourByClient,
      androidVersions: activity.androidVersions,
      minAndroidVersion: env.MIN_ANDROID_VERSION ?? null,
    },
  };
}

// ── Trends ───────────────────────────────────────────────────────────────────

export const TREND_RANGES = ['24h', '7d', '30d'] as const;
export type TrendRange = (typeof TREND_RANGES)[number];

const RANGES: Record<TrendRange, { ms: number; bucket: BucketSize; liveStepMs: number }> = {
  '24h': { ms: DAY_MS, bucket: 'hour', liveStepMs: 5 * 60_000 }, // every snapshot: 288 points
  '7d': { ms: 7 * DAY_MS, bucket: 'hour', liveStepMs: 30 * 60_000 }, // 336 points
  '30d': { ms: 30 * DAY_MS, bucket: 'day', liveStepMs: 2 * HOUR_MS }, // 360 points
};

/** The busiest-hours heatmap covers 4 whole weeks, whatever the range. */
const HEATMAP_MS = 28 * DAY_MS;

export interface LivePoint {
  at: string;
  onlinePlayers: number;
  liveGames: number;
  waitingGames: number;
  connections: number;
  requestsPerMinute: number;
  p95Ms: number | null;
  serverErrorRate: number | null;
}

export interface InsightsTrends {
  range: TrendRange;
  generatedAt: string;
  from: string;
  to: string;
  bucketSeconds: number;
  /** Every step from `from` to now, oldest first; empty steps are 0. */
  activity: ActivityBucket[];
  /** The same totals over the period before, for "change against the previous period". */
  previous: { games: number; signups: number };
  /** The 5-minute snapshots, averaged per `liveStepSeconds`; steps without one are left out. */
  live: LivePoint[];
  liveStepSeconds: number;
  /** Games started per hour over the last 28 days (hours on the viewer's clock), for the heatmap. */
  gamesByHour: { from: string; counts: number[] };
}

/** The start of the step that holds `sec`, on the viewer's clock (offset in seconds). */
function stepStart(sec: number, step: number, offset: number): number {
  return Math.floor((sec + offset) / step) * step - offset;
}

function fill(
  buckets: ActivityBucket[],
  fromSec: number,
  toSec: number,
  step: number,
  offset: number,
) {
  const byStart = new Map(buckets.map((b) => [b.start, b]));
  const filled: ActivityBucket[] = [];
  for (let start = stepStart(fromSec, step, offset); start <= toSec; start += step) {
    filled.push(byStart.get(start) ?? { start, games: 0, signups: 0, activePlayers: 0 });
  }
  return filled;
}

function averageSnapshots(rows: InsightSnapshotRow[], stepMs: number): LivePoint[] {
  const groups = new Map<number, InsightSnapshotRow[]>();
  for (const row of rows) {
    const key = Math.floor(row.takenAt.getTime() / stepMs) * stepMs;
    const group = groups.get(key) ?? [];
    group.push(row);
    groups.set(key, group);
  }
  const mean = (values: number[]) =>
    values.length === 0 ? null : values.reduce((sum, v) => sum + v, 0) / values.length;
  const round = (n: number | null, digits = 1) =>
    n === null ? null : Math.round(n * 10 ** digits) / 10 ** digits;
  return [...groups]
    .sort(([a], [b]) => a - b)
    .map(([at, group]) => ({
      at: new Date(at).toISOString(),
      onlinePlayers: round(mean(group.map((g) => g.onlinePlayers))) ?? 0,
      liveGames: round(mean(group.map((g) => g.liveGames))) ?? 0,
      waitingGames: round(mean(group.map((g) => g.waitingGames))) ?? 0,
      connections: round(mean(group.map((g) => g.connections))) ?? 0,
      requestsPerMinute: round(mean(group.map((g) => g.requestsPerMinute))) ?? 0,
      p95Ms: round(mean(group.flatMap((g) => (g.p95Ms === null ? [] : [g.p95Ms]))), 0),
      serverErrorRate: round(
        mean(group.flatMap((g) => (g.serverErrorRate === null ? [] : [g.serverErrorRate]))),
        4,
      ),
    }));
}

async function buildTrends(
  range: TrendRange,
  utcOffsetMinutes: number,
  now: number,
): Promise<InsightsTrends> {
  const { ms, bucket, liveStepMs } = RANGES[range];
  const step = BUCKET_SECONDS[bucket];
  const offset = utcOffsetMinutes * 60;
  const from = now - ms;
  const previousFrom = from - ms;
  const heatmapFrom = stepStart(Math.floor((now - HEATMAP_MS) / 1000), 3_600, offset) * 1000;
  const repo = getInsightsRepository();

  const [activity, previousActivity, hourly, snapshots] = await Promise.all([
    repo.getActivity(new Date(from), bucket, utcOffsetMinutes),
    repo.getActivity(new Date(previousFrom), bucket, utcOffsetMinutes),
    repo.getActivity(new Date(heatmapFrom), 'hour', utcOffsetMinutes),
    getInsightSnapshotsRepository().listSnapshots(new Date(from)),
  ]);

  const nowSec = Math.floor(now / 1000);
  const fromSec = Math.floor(from / 1000);
  const previous = { games: 0, signups: 0 };
  for (const b of previousActivity) {
    // Whole steps that start before this period's first step.
    if (b.start < stepStart(fromSec, step, offset) && b.start >= Math.floor(previousFrom / 1000)) {
      previous.games += b.games;
      previous.signups += b.signups;
    }
  }
  const hours = fill(hourly, heatmapFrom / 1000, nowSec, 3_600, offset);

  return {
    range,
    generatedAt: new Date(now).toISOString(),
    from: new Date(from).toISOString(),
    to: new Date(now).toISOString(),
    bucketSeconds: step,
    activity: fill(activity, fromSec, nowSec, step, offset),
    previous,
    live: averageSnapshots(snapshots, liveStepMs),
    liveStepSeconds: liveStepMs / 1000,
    gamesByHour: { from: new Date(heatmapFrom).toISOString(), counts: hours.map((h) => h.games) },
  };
}

// ── Cache ────────────────────────────────────────────────────────────────────

interface CacheEntry<T> {
  at: number;
  value: Promise<T>;
}

let summaryCache: CacheEntry<InsightsSummary> | undefined;
const trendsCache = new Map<string, CacheEntry<InsightsTrends>>();

function cached<T>(
  entry: CacheEntry<T> | undefined,
  maxAgeMs: number,
  now: number,
  build: () => Promise<T>,
  store: (entry: CacheEntry<T> | undefined) => void,
): Promise<T> {
  if (entry && now - entry.at < maxAgeMs && now >= entry.at) return entry.value;
  const value = build();
  store({ at: now, value });
  // A failed computation is not kept: the next caller tries again.
  value.catch(() => store(undefined));
  return value;
}

export function getSummary(now = Date.now()): Promise<InsightsSummary> {
  return cached(
    summaryCache,
    SUMMARY_CACHE_MS,
    now,
    () => buildSummary(now),
    (e) => {
      summaryCache = e;
    },
  );
}

export function getTrends(
  range: TrendRange,
  utcOffsetMinutes = 0,
  now = Date.now(),
): Promise<InsightsTrends> {
  const key = `${range}@${utcOffsetMinutes}`;
  return cached(
    trendsCache.get(key),
    TRENDS_CACHE_MS,
    now,
    () => buildTrends(range, utcOffsetMinutes, now),
    (e) => {
      if (e) trendsCache.set(key, e);
      else trendsCache.delete(key);
    },
  );
}

/** Forget the cached answers. For tests only. */
export function clearInsightsCache(): void {
  summaryCache = undefined;
  trendsCache.clear();
}
