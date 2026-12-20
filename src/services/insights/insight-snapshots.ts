/**
 * Every 5 minutes, the live numbers are saved as one row (GitHub issue #106), so the Insights
 * trends can show online players, live games and response times over days. Rows older than 30
 * days are deleted at the same time.
 *
 * On the shared test database they stay in this server's memory instead: that database is
 * public and shared by every contributor's server (like the logs, which aren't saved there).
 */
import { env } from '../../config/env.js';
import { logger as rootLogger } from '../../lib/logger/index.js';
import {
  createMemorySnapshotsRepository,
  getInsightSnapshotsRepository,
  setInsightSnapshotsRepository,
} from '../../repositories/insights.repository.js';
import { readLiveNumbers } from './insights.service.js';
import { readTraffic } from './live-metrics.js';
import { readEventLoopDelay } from './server-health.js';

const logger = rootLogger.child({ service: 'insights' });

export const SNAPSHOT_EVERY_MS = 5 * 60_000;
export const KEEP_SNAPSHOTS_MS = 30 * 24 * 60 * 60_000;

let timer: NodeJS.Timeout | undefined;

/** Save the live numbers now (the time is rounded down to the 5 minutes). */
export async function takeSnapshot(now = Date.now()): Promise<void> {
  const { live, sockets, online } = readLiveNumbers(now);
  const traffic = readTraffic(now);
  const repo = getInsightSnapshotsRepository();
  await repo.insertSnapshot({
    takenAt: new Date(Math.floor(now / SNAPSHOT_EVERY_MS) * SNAPSHOT_EVERY_MS),
    onlinePlayers: online,
    playersInGames: sockets.players,
    liveGames: live.active,
    waitingGames: live.waiting,
    connections: sockets.connections,
    requestsPerMinute: Math.round(traffic.requestsPerMinute * 10) / 10,
    p95Ms: traffic.responseMs.p95,
    serverErrorRate: traffic.serverErrorRate,
    eventLoopDelayMs: Math.round(readEventLoopDelay().p99Ms * 10) / 10,
    memoryRssMb: Math.round(process.memoryUsage().rss / (1024 * 1024)),
  });
  await repo.deleteSnapshotsBefore(new Date(now - KEEP_SNAPSHOTS_MS));
}

/** Start the 5-minute snapshots (server.ts). */
export function startInsightSnapshots(): void {
  if (env.databaseTarget === 'test')
    setInsightSnapshotsRepository(createMemorySnapshotsRepository());
  timer = setInterval(() => {
    takeSnapshot().catch((error: unknown) => {
      logger.warn('insights snapshot not saved', { err: error });
    });
  }, SNAPSHOT_EVERY_MS);
  timer.unref(); // this timer alone must not keep the process alive
}

export function stopInsightSnapshots(): void {
  clearInterval(timer);
  timer = undefined;
}
