import { beforeEach, describe, expect, it } from '@jest/globals';
import { getInsightSnapshotsRepository } from '../../../../src/repositories/insights.repository.js';
import {
  KEEP_SNAPSHOTS_MS,
  SNAPSHOT_EVERY_MS,
  takeSnapshot,
} from '../../../../src/services/insights/insight-snapshots.js';
import {
  clearLiveMetrics,
  recordPlayerSeen,
  recordRequest,
} from '../../../../src/services/insights/live-metrics.js';
import { clearGames, createGame } from '../../../../src/services/games.service.js';
import { clearUsers } from '../../../support/memory-repositories.js';
import { createTestPlayer } from '../../../support/players.js';

beforeEach(async () => {
  clearLiveMetrics();
  clearGames();
  clearUsers();
  await getInsightSnapshotsRepository().deleteSnapshotsBefore(new Date(8.64e15));
});

describe('takeSnapshot', () => {
  it('saves the live numbers on the 5-minute mark, counts only', async () => {
    const alice = await createTestPlayer();
    createGame(alice, 'white');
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
