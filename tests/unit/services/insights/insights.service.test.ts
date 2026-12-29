import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { NewGameRow } from '../../../../src/db/schema/index.js';
import {
  getInsightSnapshotsRepository,
  setInsightsRepository,
  type InsightsRepository,
} from '../../../../src/repositories/insights.repository.js';
import {
  SUMMARY_CACHE_MS,
  clearInsightsCache,
  getSummary,
  getTrends,
} from '../../../../src/services/insights/insights.service.js';
import {
  clearLiveMetrics,
  recordPlayerSeen,
} from '../../../../src/services/insights/live-metrics.js';
import { setDatabasePing } from '../../../../src/services/insights/server-health.js';
import { gameManager } from '../../../../src/services/game-manager.js';
import {
  clearSavedGames,
  clearUsers,
  memoryGamesRepository,
  memoryInsightsRepository,
} from '../../../support/memory-repositories.js';
import { createTestPlayer } from '../../../support/players.js';

const HOUR = 3_600_000;
const DAY = 24 * HOUR;

let counter = 0;
function savedGame(startedAt: number, fields: Partial<NewGameRow> = {}): Promise<void> {
  return memoryGamesRepository.insertFinishedGame(
    {
      id: `G${String(++counter).padStart(7, '0')}`,
      whiteUserId: null,
      whiteName: 'w',
      blackUserId: null,
      blackName: 'b',
      winner: 'white',
      endReason: 'checkmate',
      initialMs: 600_000,
      incrementMs: 0,
      whiteMsLeft: 1,
      blackMsLeft: 1,
      finalFen: '8/8/8/8/8/8/8/8 w - - 0 1',
      moveCount: 40,
      createdAt: new Date(startedAt),
      startedAt: new Date(startedAt),
      endedAt: new Date(startedAt + 10 * 60_000),
      ...fields,
    },
    [],
  );
}

beforeEach(() => {
  clearInsightsCache();
  clearLiveMetrics();
  gameManager.clear();
  clearUsers();
  clearSavedGames();
  setInsightsRepository(memoryInsightsRepository);
  setDatabasePing(async () => {});
});

afterEach(() => {
  jest.restoreAllMocks();
});

describe('getSummary', () => {
  it('puts the live numbers, the totals and the server together', async () => {
    const alice = await createTestPlayer();
    const bob = await createTestPlayer();
    const carol = await createTestPlayer();
    const { gameId } = gameManager.createGame(alice, 'white');
    gameManager.joinAsPlayer(gameId, bob);
    gameManager.createGame(carol, 'black');
    recordPlayerSeen(alice.playerId, { client: 'website' });
    recordPlayerSeen(carol.playerId, { client: 'android', androidVersion: '1.0.5' });
    const now = Date.now();
    await savedGame(now - HOUR, { whiteUserId: alice.playerId, blackUserId: bob.playerId });
    await savedGame(now - 2 * DAY, { winner: null, endReason: 'draw_agreed', rematchOf: null });

    const summary = await getSummary(now);

    expect(summary.players).toMatchObject({
      online: 2,
      onlineByClient: { website: 1, 'home-screen': 0, android: 1 },
      accounts: { total: 3, new24h: 3 },
      active: { last24h: 2 },
    });
    expect(summary.games).toMatchObject({
      live: 1,
      waiting: 1,
      started: { last24h: 1, last7d: 2, last30d: 2 },
      results30d: { white: 1, black: 0, draw: 1 },
      endReasons30d: { checkmate: 1, draw_agreed: 1 },
      rematchRate30d: 0,
      length30d: { averageMoves: 40, medianMinutes: 10 },
    });
    expect(summary.server.database.status).toBe('up');
    expect(summary.server.nodeVersion).toBe(process.version);
    // The machine (#262): cores, CPU since the previous summary, memory.
    expect(summary.server.machine.cores).toBeGreaterThanOrEqual(1);
    expect(summary.server.machine.memoryMb.total).toBeGreaterThan(0);
    expect(Object.keys(summary.server.machine.cpuPercent).sort()).toEqual(['machine', 'process']);
    expect(summary.apps.androidVersions).toEqual([{ version: '1.0.5', players: 1 }]);
  });

  it('never contains a player id, name or email', async () => {
    const alice = await createTestPlayer('alice_secret');
    recordPlayerSeen(alice.playerId, { client: 'website' });
    await savedGame(Date.now() - HOUR, { whiteUserId: alice.playerId, whiteName: 'alice_secret' });
    const json = JSON.stringify(await getSummary());
    expect(json).not.toContain(alice.playerId);
    expect(json).not.toContain('alice_secret');
  });

  it('reports the database as down when it does not answer', async () => {
    setDatabasePing(async () => {
      throw new Error('unreachable');
    });
    expect((await getSummary()).server.database).toEqual({ status: 'down', queryMs: null });
  });

  it('computes once per 10 seconds, for every caller', async () => {
    const getTotals = jest.spyOn(memoryInsightsRepository, 'getTotals');
    const now = Date.now();
    await Promise.all([getSummary(now), getSummary(now + 1)]);
    await getSummary(now + SUMMARY_CACHE_MS - 1);
    expect(getTotals).toHaveBeenCalledTimes(1);
    await getSummary(now + SUMMARY_CACHE_MS);
    expect(getTotals).toHaveBeenCalledTimes(2);
  });

  it('does not keep a failed computation', async () => {
    const failing: InsightsRepository = {
      ...memoryInsightsRepository,
      getTotals: async () => {
        throw new Error('database down');
      },
    };
    setInsightsRepository(failing);
    const now = Date.now();
    await expect(getSummary(now)).rejects.toThrow('database down');
    setInsightsRepository(memoryInsightsRepository);
    await expect(getSummary(now + 1)).resolves.toBeDefined();
  });
});

describe('getTrends', () => {
  const NOW = Date.UTC(2026, 11, 21, 12, 30); // 18:00 in India

  it('fills every hour of the last 24 hours and compares with the 24 hours before', async () => {
    await savedGame(NOW - 2 * HOUR);
    await savedGame(NOW - 2 * HOUR + 60_000);
    await savedGame(NOW - 30 * HOUR); // the previous period

    const trends = await getTrends('24h', 0, NOW);

    expect(trends.bucketSeconds).toBe(3600);
    expect(trends.activity.length).toBeGreaterThanOrEqual(24);
    expect(trends.activity.reduce((sum, b) => sum + b.games, 0)).toBe(2);
    expect(trends.previous.games).toBe(1);
    for (let i = 1; i < trends.activity.length; i++) {
      expect(trends.activity[i]!.start - trends.activity[i - 1]!.start).toBe(3600);
    }
  });

  it('starts days at the viewer’s midnight', async () => {
    await savedGame(NOW - HOUR);
    const trends = await getTrends('30d', 330, NOW);
    expect(trends.bucketSeconds).toBe(86_400);
    for (const bucket of trends.activity) expect((bucket.start + 330 * 60) % 86_400).toBe(0);
    expect(trends.activity.at(-1)!.games).toBe(1);
  });

  it('gives 4 weeks of hours for the heatmap, whatever the range', async () => {
    await savedGame(NOW - 3 * DAY);
    const trends = await getTrends('24h', 0, NOW);
    expect(trends.gamesByHour.counts.length).toBeGreaterThanOrEqual(28 * 24);
    expect(trends.gamesByHour.counts.reduce((sum, n) => sum + n, 0)).toBe(1);
  });

  it('averages the snapshots per step', async () => {
    const snapshots = getInsightSnapshotsRepository();
    const base = {
      playersInGames: 0,
      waitingGames: 0,
      connections: 0,
      requestsPerMinute: 10,
      p95Ms: 100,
      serverErrorRate: 0,
      eventLoopDelayMs: 1,
      memoryRssMb: 100,
    };
    const step = Math.floor(NOW / (30 * 60_000)) * 30 * 60_000 - 30 * 60_000;
    await snapshots.insertSnapshot({
      ...base,
      takenAt: new Date(step),
      onlinePlayers: 2,
      liveGames: 1,
    });
    await snapshots.insertSnapshot({
      ...base,
      takenAt: new Date(step + 5 * 60_000),
      onlinePlayers: 4,
      liveGames: 3,
      p95Ms: null,
    });

    const trends = await getTrends('7d', 0, NOW);

    expect(trends.liveStepSeconds).toBe(1800);
    expect(trends.live).toEqual([
      expect.objectContaining({ onlinePlayers: 3, liveGames: 2, p95Ms: 100 }),
    ]);
    await snapshots.deleteSnapshotsBefore(new Date(NOW + 1));
  });
});
