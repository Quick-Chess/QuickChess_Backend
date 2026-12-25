/**
 * Bot game numbers over days (GitHub issue #95, GET /admin/bots): totals, rates and averages per
 * opponent, from the saved games (the in-memory repository; the SQL is tested on PGlite in
 * tests/db/insights.repository.test.ts).
 */
import { beforeEach, describe, expect, it } from '@jest/globals';
import type { NewGameRow } from '../../../src/db/schema/index.js';
import { getBotStats } from '../../../src/services/bot-stats.service.js';
import { finishedGame } from '../../support/db-rows.js';
import { clearSavedGames, memoryGamesRepository } from '../../support/memory-repositories.js';

const NOW = Date.parse('2026-12-25T12:00:00Z');
const HOUR = 3_600_000;
const DAY = 24 * HOUR;
const player = { id: '00000000-0000-4000-8000-000000000001', name: 'alice' };

async function botGame(hoursAgo: number, overrides: Partial<NewGameRow> = {}) {
  const startedAt = new Date(NOW - hoursAgo * HOUR);
  const botColor = overrides.botColor ?? 'black';
  const bot = { id: null, name: 'Pip · Level 1' };
  const [white, black] = botColor === 'black' ? [player, bot] : [bot, player];
  await memoryGamesRepository.insertFinishedGame(
    finishedGame(white, black, {
      startedAt,
      createdAt: startedAt,
      endedAt: new Date(startedAt.getTime() + 10 * 60_000),
      botColor,
      botLevel: 1,
      botElo: 400,
      botMovetimeMs: 50,
      botCharacterId: 'pip',
      ...overrides,
    }),
    [],
  );
}

beforeEach(() => clearSavedGames());

describe('getBotStats', () => {
  it('no bot games: zero counts and null rates', async () => {
    const stats = await getBotStats('30d', 0, NOW);
    expect(stats).toEqual({
      range: '30d',
      from: new Date(NOW - 30 * DAY).toISOString(),
      totals: {
        games: 0,
        aborted: 0,
        playerWins: 0,
        botWins: 0,
        draws: 0,
        hintsUsed: 0,
        takebacks: 0,
        assisted: 0,
        completionRate: null,
        abortRate: null,
        averageHints: null,
        averageTakebacks: null,
        assistedShare: null,
      },
      byOpponent: [],
      perDay: [],
    });
  });

  it('totals, rates and averages; opponents most played first', async () => {
    await botGame(1, { winner: 'white', hintsUsed: 2, assisted: true });
    await botGame(2, { winner: 'black', takebackCount: 3, assisted: true });
    await botGame(3, { winner: null, endReason: 'aborted', moveCount: 0 });
    await botGame(4, { winner: null, endReason: 'stalemate', hintsUsed: 1, assisted: true });
    await botGame(5, { botCharacterId: 'juno', botLevel: 3, winner: 'black' });

    const stats = await getBotStats('30d', 0, NOW);
    expect(stats.totals).toEqual({
      games: 5,
      aborted: 1,
      playerWins: 1,
      botWins: 2,
      draws: 1,
      hintsUsed: 3,
      takebacks: 3,
      assisted: 3,
      completionRate: 0.8,
      abortRate: 0.2,
      averageHints: 0.6,
      averageTakebacks: 0.6,
      assistedShare: 0.6,
    });
    expect(stats.byOpponent.map((o) => [o.characterId, o.level, o.games])).toEqual([
      ['pip', 1, 4],
      ['juno', 3, 1],
    ]);
    expect(stats.byOpponent[0]).toMatchObject({ completionRate: 0.75, averageHints: 0.75 });
    expect(stats.perDay).toEqual([{ start: Date.parse('2026-12-25T00:00:00Z') / 1000, games: 5 }]);
  });

  it('7d leaves out older games; games between people never count', async () => {
    await botGame(2 * 24);
    await botGame(10 * 24);
    await memoryGamesRepository.insertFinishedGame(
      finishedGame(player, { id: null, name: 'bob' }, { startedAt: new Date(NOW - HOUR) }),
      [],
    );

    expect((await getBotStats('7d', 0, NOW)).totals.games).toBe(1);
    expect((await getBotStats('30d', 0, NOW)).totals.games).toBe(2);
  });

  it('ties: by character id, then level', async () => {
    await botGame(1, { botCharacterId: 'rook', botLevel: 5 });
    await botGame(2, { botCharacterId: 'ada', botLevel: 4 });
    await botGame(3, { botCharacterId: 'ada', botLevel: 2 });

    const stats = await getBotStats('30d', 0, NOW);
    expect(stats.byOpponent.map((o) => `${o.characterId}:${o.level}`)).toEqual([
      'ada:2',
      'ada:4',
      'rook:5',
    ]);
  });
});
