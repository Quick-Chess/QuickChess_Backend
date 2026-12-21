/**
 * The Insights repository against a real Postgres (PGlite, #119): the totals (accounts, games,
 * active and returning players, results, endings, game length, rematches), activity per hour or
 * day on the viewer's clock, and the 5-minute snapshots.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import {
  postgresInsightsRepository as insights,
  postgresSnapshotsRepository as snapshots,
} from '../../src/repositories/insights.repository.js';
import { postgresGamesRepository as games } from '../../src/repositories/games.repository.js';
import { createAccount, finishedGame } from '../support/db-rows.js';
import { useTestDatabase, type TestDatabase } from '../support/test-database.js';

let database: TestDatabase;
beforeAll(async () => {
  database = await useTestDatabase();
}, 60_000);
beforeEach(async () => {
  await database.empty();
});
afterAll(async () => {
  await database.close();
});

const NOW = new Date('2026-12-21T12:00:00Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const ago = (ms: number) => new Date(NOW.getTime() - ms);

/** An account created at `createdAt`. */
async function accountCreated(name: string, createdAt: Date) {
  const user = await createAccount(name);
  await database.query('update users set created_at = $1 where id = $2', [createdAt, user.id]);
  return { id: user.id, name };
}

/** A saved game that started at `startedAt` and lasted `minutes`. */
async function gamePlayed(
  white: { id: string | null; name: string },
  black: { id: string | null; name: string },
  startedAt: Date,
  overrides: Parameters<typeof finishedGame>[2] = {},
  minutes = 10,
) {
  const game = finishedGame(white, black, {
    startedAt,
    createdAt: startedAt,
    endedAt: new Date(startedAt.getTime() + minutes * 60_000),
    ...overrides,
  });
  await games.insertFinishedGame(game, []);
  return game;
}

describe('totals', () => {
  it('an empty database: zeros everywhere, no game length', async () => {
    expect(await insights.getTotals(NOW)).toEqual({
      accounts: { total: 0, new24h: 0, new7d: 0, new30d: 0 },
      games: { last24h: 0, last7d: 0, last30d: 0 },
      activePlayers: { last24h: 0, last7d: 0, last30d: 0 },
      returningPlayers7d: 0,
      results30d: { white: 0, black: 0, draw: 0 },
      endReasons30d: {},
      length30d: null,
      rematches30d: 0,
    });
  });

  it('accounts: all of them, and new within a day, a week, 30 days', async () => {
    await accountCreated('a1', ago(HOUR));
    await accountCreated('a2', ago(3 * DAY));
    await accountCreated('a3', ago(20 * DAY));
    await accountCreated('a4', ago(60 * DAY));
    const { accounts } = await insights.getTotals(NOW);
    expect(accounts).toEqual({ total: 4, new24h: 1, new7d: 2, new30d: 3 });
  });

  it('games, results, endings, rematches: only the last 30 days count', async () => {
    const a = await accountCreated('a', ago(90 * DAY));
    const b = await accountCreated('b', ago(90 * DAY));
    const first = await gamePlayed(a, b, ago(2 * HOUR)); // white wins, checkmate
    await gamePlayed(b, a, ago(2 * DAY), {
      winner: 'black',
      endReason: 'resignation',
      rematchOf: first.id,
    });
    await gamePlayed(a, b, ago(10 * DAY), { winner: null, endReason: 'draw_agreed' });
    await gamePlayed(a, b, ago(40 * DAY), { winner: 'black', endReason: 'timeout' }); // too old

    const totals = await insights.getTotals(NOW);
    expect(totals.games).toEqual({ last24h: 1, last7d: 2, last30d: 3 });
    expect(totals.results30d).toEqual({ white: 1, black: 1, draw: 1 });
    expect(totals.endReasons30d).toEqual({ checkmate: 1, resignation: 1, draw_agreed: 1 });
    expect(totals.rematches30d).toBe(1);
  });

  it('game length: average and median moves and minutes over games with a move', async () => {
    const a = await accountCreated('a', ago(90 * DAY));
    const b = await accountCreated('b', ago(90 * DAY));
    await gamePlayed(a, b, ago(HOUR), { moveCount: 10 }, 4);
    await gamePlayed(a, b, ago(2 * HOUR), { moveCount: 20 }, 6);
    await gamePlayed(a, b, ago(3 * HOUR), { moveCount: 60 }, 20);
    await gamePlayed(a, b, ago(4 * HOUR), { moveCount: 0, endReason: 'no_first_move' }, 1);

    const { length30d } = await insights.getTotals(NOW);
    expect(length30d).toEqual({
      averageMoves: 30,
      medianMoves: 20,
      averageMinutes: 10,
      medianMinutes: 6,
    });
  });

  it('active players: each account once, both colours, unknown (deleted) players left out', async () => {
    const a = await accountCreated('a', ago(90 * DAY));
    const b = await accountCreated('b', ago(90 * DAY));
    const c = await accountCreated('c', ago(90 * DAY));
    await gamePlayed(a, b, ago(HOUR));
    await gamePlayed(b, a, ago(2 * HOUR));
    await gamePlayed(c, { id: null, name: 'deleted' }, ago(3 * DAY));
    await gamePlayed(a, c, ago(20 * DAY));

    const { activePlayers } = await insights.getTotals(NOW);
    expect(activePlayers).toEqual({ last24h: 2, last7d: 3, last30d: 3 });
  });

  it('returning players: active this week AND played before it', async () => {
    const a = await accountCreated('a', ago(90 * DAY));
    const b = await accountCreated('b', ago(90 * DAY));
    const c = await accountCreated('c', ago(90 * DAY));
    await gamePlayed(a, b, ago(HOUR)); // a and b this week
    await gamePlayed(a, c, ago(10 * DAY)); // a (and c) before the week
    await gamePlayed(c, { id: null, name: 'x' }, ago(60 * DAY));

    expect((await insights.getTotals(NOW)).returningPlayers7d).toBe(1); // only a
  });
});

describe('activity per step', () => {
  it('per hour: games, sign-ups and players; empty hours left out; oldest first', async () => {
    const from = ago(6 * HOUR);
    const a = await accountCreated('a', new Date('2026-12-21T09:15:00Z'));
    const b = await accountCreated('b', new Date('2026-12-21T09:45:00Z'));
    await accountCreated('old', ago(30 * DAY)); // before the range
    await gamePlayed(a, b, new Date('2026-12-21T09:30:00Z'));
    await gamePlayed(b, a, new Date('2026-12-21T09:50:00Z'));
    await gamePlayed(a, { id: null, name: 'x' }, new Date('2026-12-21T11:05:00Z'));

    const steps = await insights.getActivity(from, 'hour', 0);
    expect(steps).toEqual([
      { start: Date.parse('2026-12-21T09:00:00Z') / 1000, games: 2, signups: 2, activePlayers: 2 },
      { start: Date.parse('2026-12-21T11:00:00Z') / 1000, games: 1, signups: 0, activePlayers: 1 },
    ]);
  });

  it('per day on the viewer’s clock: India (+5:30) starts the day at 18:30 UTC', async () => {
    const a = await accountCreated('a', ago(90 * DAY));
    const b = await accountCreated('b', ago(90 * DAY));
    // 19:00 UTC on the 20th is already the 21st in India.
    await gamePlayed(a, b, new Date('2026-12-20T19:00:00Z'));
    await gamePlayed(a, b, new Date('2026-12-20T17:00:00Z'));

    const india = await insights.getActivity(ago(5 * DAY), 'day', 330);
    expect(india.map((s) => [new Date(s.start * 1000).toISOString(), s.games])).toEqual([
      ['2026-12-19T18:30:00.000Z', 1], // 20 Dec in India
      ['2026-12-20T18:30:00.000Z', 1], // 21 Dec in India
    ]);

    const london = await insights.getActivity(ago(5 * DAY), 'day', 0);
    expect(london.map((s) => [new Date(s.start * 1000).toISOString(), s.games])).toEqual([
      ['2026-12-20T00:00:00.000Z', 2],
    ]);
  });

  it('negative offsets too (New York, −5:00)', async () => {
    const a = await accountCreated('a', ago(90 * DAY));
    await gamePlayed(a, { id: null, name: 'x' }, new Date('2026-12-21T03:00:00Z')); // 20 Dec, 22:00
    const steps = await insights.getActivity(ago(5 * DAY), 'day', -300);
    expect(new Date(steps[0]!.start * 1000).toISOString()).toBe('2026-12-20T05:00:00.000Z');
  });

  it('nothing in the range: no steps', async () => {
    expect(await insights.getActivity(ago(DAY), 'hour', 0)).toEqual([]);
  });
});

describe('snapshots', () => {
  const snapshot = (takenAt: Date, onlinePlayers = 3) => ({
    takenAt,
    onlinePlayers,
    playersInGames: 2,
    liveGames: 1,
    waitingGames: 0,
    connections: 2,
    requestsPerMinute: 12.5,
    p95Ms: 120,
    serverErrorRate: 0,
    eventLoopDelayMs: 4.2,
    memoryRssMb: 180,
  });

  it('saves, lists oldest first from a moment, and ignores a second snapshot for the same time', async () => {
    await snapshots.insertSnapshot(snapshot(ago(10 * 60_000)));
    await snapshots.insertSnapshot(snapshot(ago(5 * 60_000)));
    await snapshots.insertSnapshot(snapshot(ago(20 * 60_000)));
    await snapshots.insertSnapshot(snapshot(ago(5 * 60_000), 99)); // same time: ignored

    const listed = await snapshots.listSnapshots(ago(15 * 60_000));
    expect(listed.map((s) => [s.takenAt.toISOString(), s.onlinePlayers])).toEqual([
      [ago(10 * 60_000).toISOString(), 3],
      [ago(5 * 60_000).toISOString(), 3],
    ]);
    expect(listed[0]).toMatchObject({ requestsPerMinute: 12.5, p95Ms: 120, eventLoopDelayMs: 4.2 });
  });

  it('missing measurements are kept as missing', async () => {
    await snapshots.insertSnapshot({
      ...snapshot(ago(60_000)),
      p95Ms: null,
      serverErrorRate: null,
    });
    const [saved] = await snapshots.listSnapshots(ago(HOUR));
    expect(saved).toMatchObject({ p95Ms: null, serverErrorRate: null });
  });

  it('deletes those before a moment and says how many', async () => {
    await snapshots.insertSnapshot(snapshot(ago(40 * DAY)));
    await snapshots.insertSnapshot(snapshot(ago(31 * DAY)));
    await snapshots.insertSnapshot(snapshot(ago(DAY)));
    expect(await snapshots.deleteSnapshotsBefore(ago(30 * DAY))).toBe(2);
    expect(await snapshots.deleteSnapshotsBefore(ago(30 * DAY))).toBe(0);
    expect(await snapshots.listSnapshots(ago(90 * DAY))).toHaveLength(1);
  });
});
