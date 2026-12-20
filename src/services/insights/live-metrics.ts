/**
 * Live numbers for the Insights page (GitHub issue #106), kept in this server's memory: cheap to
 * record on every request, never written per request to the database, and lost on a restart
 * (the 5-minute snapshots keep their history, insight-snapshots.ts).
 *
 * - Requests: one bucket per minute for the last hour (count, 4xx, 5xx, 429, response times).
 * - Players seen: the last time each logged-in player called the API, and from which client,
 *   for "online now" and the Android versions in use. Only counts ever leave this file: no id,
 *   name or email.
 * - WebSocket refusals for too many connections (the other rate limit).
 *
 * Every function takes `now` so tests control time.
 */
import { compareVersions } from '../../lib/auth/app-version.js';

/** Where a request comes from. */
export type ClientKind = 'website' | 'home-screen' | 'android';
export const CLIENT_KINDS: readonly ClientKind[] = ['website', 'home-screen', 'android'];

const MINUTE_MS = 60_000;
const KEEP_MINUTES = 60;
/** Response times kept per minute: enough for percentiles, bounded under heavy traffic. */
const MAX_SAMPLES_PER_MINUTE = 2_000;
/** "Online now": called the API within this time. */
export const ONLINE_WINDOW_MS = 5 * MINUTE_MS;
/** Android versions in use: players seen with the app within this time. */
export const APP_VERSIONS_WINDOW_MS = 7 * 24 * 60 * MINUTE_MS;

interface MinuteBucket {
  minute: number; // Math.floor(time / MINUTE_MS)
  requests: number;
  clientErrors: number; // 4xx except 429
  serverErrors: number; // 5xx
  rateLimited: number; // 429 and refused WebSocket connections
  durations: number[];
  byClient: Record<ClientKind, number>;
}

interface PlayerSeen {
  at: number;
  client: ClientKind;
  androidVersion?: string;
}

const buckets: MinuteBucket[] = [];
const playersSeen = new Map<string, PlayerSeen>();
let lastPruneAt = 0;

function bucketAt(now: number): MinuteBucket {
  const minute = Math.floor(now / MINUTE_MS);
  const last = buckets.at(-1);
  if (last && last.minute === minute) return last;
  const bucket: MinuteBucket = {
    minute,
    requests: 0,
    clientErrors: 0,
    serverErrors: 0,
    rateLimited: 0,
    durations: [],
    byClient: { website: 0, 'home-screen': 0, android: 0 },
  };
  buckets.push(bucket);
  while (buckets.length > 0 && buckets[0]!.minute <= minute - KEEP_MINUTES) buckets.shift();
  return bucket;
}

/** One finished HTTP request (request-logger.ts). */
export function recordRequest(
  request: { status: number; durationMs: number; client: ClientKind },
  now = Date.now(),
): void {
  const bucket = bucketAt(now);
  bucket.requests++;
  bucket.byClient[request.client]++;
  if (request.status === 429) bucket.rateLimited++;
  else if (request.status >= 500) bucket.serverErrors++;
  else if (request.status >= 400) bucket.clientErrors++;
  if (bucket.durations.length < MAX_SAMPLES_PER_MINUTE) bucket.durations.push(request.durationMs);
}

/** A WebSocket connection refused for going over a limit (close code 4429). */
export function recordRateLimited(now = Date.now()): void {
  bucketAt(now).rateLimited++;
}

/** A logged-in player called the API (require-player.ts). */
export function recordPlayerSeen(
  playerId: string,
  seen: { client: ClientKind; androidVersion?: string },
  now = Date.now(),
): void {
  playersSeen.set(playerId, { at: now, ...seen });
  if (now - lastPruneAt > MINUTE_MS) {
    lastPruneAt = now;
    for (const [id, player] of playersSeen) {
      if (now - player.at > APP_VERSIONS_WINDOW_MS) playersSeen.delete(id);
    }
  }
}

/** Players who called the API in the last 5 minutes: their ids stay inside the server. */
export function recentlySeenPlayerIds(now = Date.now()): Set<string> {
  const ids = new Set<string>();
  for (const [id, player] of playersSeen) {
    if (now - player.at <= ONLINE_WINDOW_MS) ids.add(id);
  }
  return ids;
}

/** The value below which `fraction` of the sorted values fall (nearest rank). */
export function percentile(sorted: readonly number[], fraction: number): number | null {
  if (sorted.length === 0) return null;
  const rank = Math.ceil(fraction * sorted.length) - 1;
  return sorted[Math.min(sorted.length - 1, Math.max(0, rank))]!;
}

export interface TrafficNumbers {
  /** Over the last 5 full and current minutes. */
  requestsPerMinute: number;
  responseMs: { p50: number | null; p95: number | null; p99: number | null };
  /** Shares of the requests (0–1) over the same 5 minutes; null without requests. */
  clientErrorRate: number | null;
  serverErrorRate: number | null;
  /** Requests refused with 429 and WebSocket connections refused, in the last hour. */
  rateLimitedLastHour: number;
  /** Requests per client in the last hour. */
  requestsLastHourByClient: Record<ClientKind, number>;
  /** Per minute for the last hour, oldest first (for the sparkline). */
  perMinute: { at: string; requests: number; serverErrors: number; p95: number | null }[];
}

/** Requests, response times, errors and rate limits. */
export function readTraffic(now = Date.now()): TrafficNumbers {
  const minute = Math.floor(now / MINUTE_MS);
  const recent = buckets.filter((b) => b.minute > minute - 5);
  const lastHour = buckets.filter((b) => b.minute > minute - KEEP_MINUTES);
  const requests = recent.reduce((sum, b) => sum + b.requests, 0);
  const durations = recent.flatMap((b) => b.durations).sort((a, b) => a - b);
  const byClient: Record<ClientKind, number> = { website: 0, 'home-screen': 0, android: 0 };
  for (const bucket of lastHour) {
    for (const kind of CLIENT_KINDS) byClient[kind] += bucket.byClient[kind];
  }
  // Minutes of the last hour, including the empty ones.
  const perMinute: TrafficNumbers['perMinute'] = [];
  for (let m = minute - KEEP_MINUTES + 1; m <= minute; m++) {
    const bucket = lastHour.find((b) => b.minute === m);
    perMinute.push({
      at: new Date(m * MINUTE_MS).toISOString(),
      requests: bucket?.requests ?? 0,
      serverErrors: bucket?.serverErrors ?? 0,
      p95: bucket
        ? percentile(
            [...bucket.durations].sort((a, b) => a - b),
            0.95,
          )
        : null,
    });
  }
  const share = (n: number) => (requests === 0 ? null : n / requests);
  return {
    // The current minute is still running: divide by the minutes that actually passed.
    requestsPerMinute: requests / Math.max(1, Math.min(5, recent.length)),
    responseMs: {
      p50: percentile(durations, 0.5),
      p95: percentile(durations, 0.95),
      p99: percentile(durations, 0.99),
    },
    clientErrorRate: share(recent.reduce((sum, b) => sum + b.clientErrors, 0)),
    serverErrorRate: share(recent.reduce((sum, b) => sum + b.serverErrors, 0)),
    rateLimitedLastHour: lastHour.reduce((sum, b) => sum + b.rateLimited, 0),
    requestsLastHourByClient: byClient,
    perMinute,
  };
}

export interface PlayerActivity {
  /** Called the API in the last 5 minutes, per client. */
  onlineByClient: Record<ClientKind, number>;
  /** Android app versions of the players seen with the app in the last 7 days, newest first. */
  androidVersions: { version: string; players: number }[];
}

export function readPlayerActivity(now = Date.now()): PlayerActivity {
  const onlineByClient: Record<ClientKind, number> = { website: 0, 'home-screen': 0, android: 0 };
  const versions = new Map<string, number>();
  for (const player of playersSeen.values()) {
    const age = now - player.at;
    if (age <= ONLINE_WINDOW_MS) onlineByClient[player.client]++;
    if (player.androidVersion && age <= APP_VERSIONS_WINDOW_MS) {
      versions.set(player.androidVersion, (versions.get(player.androidVersion) ?? 0) + 1);
    }
  }
  const androidVersions = [...versions]
    .map(([version, players]) => ({ version, players }))
    .sort((a, b) => compareVersions(b.version, a.version));
  return { onlineByClient, androidVersions };
}

/** Forget everything. For tests only. */
export function clearLiveMetrics(): void {
  buckets.length = 0;
  playersSeen.clear();
  lastPruneAt = 0;
}
