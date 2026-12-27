import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  getInsightSnapshotsRepository,
  setInsightSnapshotsRepository,
} from '../../../../src/repositories/insights.repository.js';
import {
  KEEP_SNAPSHOTS_MS,
  SNAPSHOT_EVERY_MS,
  startInsightSnapshots,
  stopInsightSnapshots,
  takeSnapshot,
} from '../../../../src/services/insights/insight-snapshots.js';
import {
  clearLiveMetrics,
  recordPlayerSeen,
  recordRequest,
} from '../../../../src/services/insights/live-metrics.js';
import { gameManager } from '../../../../src/services/game-manager.js';
import { clearUsers } from '../../../support/memory-repositories.js';
import { createTestPlayer } from '../../../support/players.js';

beforeEach(async () => {
  clearLiveMetrics();
  gameManager.clear();
  clearUsers();
  await getInsightSnapshotsRepository().deleteSnapshotsBefore(new Date(8.64e15));
});

describe('takeSnapshot', () => {
  it('saves the live numbers on the 5-minute mark, counts only', async () => {
    const alice = await createTestPlayer();
    gameManager.createGame(alice, 'white');
    const now = Date.now();
    recordPlayerSeen(alice.playerId, { client: 'website' }, now);
    recordRequest({ status: 200, durationMs: 12, client: 'website' }, now);

    await takeSnapshot(now);

    const [snapshot] = await getInsightSnapshotsRepository().listSnapshots(new Date(0));
    expect(snapshot!.takenAt.getTime() % SNAPSHOT_EVERY_MS).toBe(0);
    expect(snapshot).toMatchObject({ onlinePlayers: 1, waitingGames: 1, liveGames: 0, p95Ms: 12 });
    expect(JSON.stringify(snapshot)).not.toContain(alice.playerId);
  });

  it('deletes snapshots older than 30 days', async () => {
    const now = Date.now();
    await takeSnapshot(now - KEEP_SNAPSHOTS_MS - SNAPSHOT_EVERY_MS);
    await takeSnapshot(now);
    expect(await getInsightSnapshotsRepository().listSnapshots(new Date(0))).toHaveLength(1);
  });
});

describe('the 5-minute schedule (#120)', () => {
  afterEach(() => {
    stopInsightSnapshots();
    jest.useRealTimers();
  });

  it('takes a snapshot every 5 minutes until stopped', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    startInsightSnapshots();
    await jest.advanceTimersByTimeAsync(SNAPSHOT_EVERY_MS);
    await jest.advanceTimersByTimeAsync(SNAPSHOT_EVERY_MS);
    expect(await getInsightSnapshotsRepository().listSnapshots(new Date(0))).toHaveLength(2);

    stopInsightSnapshots();
    await jest.advanceTimersByTimeAsync(SNAPSHOT_EVERY_MS);
    expect(await getInsightSnapshotsRepository().listSnapshots(new Date(0))).toHaveLength(2);
  });

  it('a snapshot that can’t be saved is logged and the schedule goes on', async () => {
    jest.useFakeTimers({ doNotFake: ['nextTick', 'setImmediate', 'queueMicrotask'] });
    const working = getInsightSnapshotsRepository();
    const insertSnapshot = jest.fn(async () => {
      throw new Error('database down');
    });
    setInsightSnapshotsRepository({ ...working, insertSnapshot });
    startInsightSnapshots();
    await jest.advanceTimersByTimeAsync(2 * SNAPSHOT_EVERY_MS);
    expect(insertSnapshot).toHaveBeenCalledTimes(2);
    setInsightSnapshotsRepository(working);
  });

  it('on the shared test database, snapshots stay in this server’s memory', async () => {
    jest.resetModules();
    const { env } = await import('../../../../src/config/env.js');
    jest.unstable_mockModule('../../../../src/config/env.js', () => ({
      env: { ...env, databaseTarget: 'test' },
    }));
    const repositories = await import('../../../../src/repositories/insights.repository.js');
    const fresh = await import('../../../../src/services/insights/insight-snapshots.js');
    const before = repositories.getInsightSnapshotsRepository();
    fresh.startInsightSnapshots();
    expect(repositories.getInsightSnapshotsRepository()).not.toBe(before);
    expect(repositories.getInsightSnapshotsRepository()).not.toBe(
      repositories.postgresSnapshotsRepository,
    );
    fresh.stopInsightSnapshots();
  });
});
