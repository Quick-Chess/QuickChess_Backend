/**
 * Bot game numbers over days (GitHub issue #95), for the admin dashboard (GET /admin/bots): from
 * the saved games, by opponent (character and level) and per day, with the rates and averages
 * the product decisions asked for: completion and abort rates, hints and takebacks per game, the
 * share of Assisted games. Counts only, never a player (admin only: decided 25 Dec 2026).
 *
 * The live numbers (engine, queue, the last 24 hours) are in bot-monitoring.ts.
 */
import {
  getInsightsRepository,
  type BotOpponentTotals,
} from '../repositories/insights.repository.js';

const DAY_MS = 24 * 60 * 60 * 1000;
export const BOT_STATS_RANGES = { '7d': 7, '30d': 30 } as const;
export type BotStatsRange = keyof typeof BOT_STATS_RANGES;

/** The counts, plus what follows from them (null without games). */
export interface BotGroupStats extends Omit<BotOpponentTotals, 'characterId' | 'level'> {
  /** Games that ended with a result (not aborted) / games. */
  completionRate: number | null;
  abortRate: number | null;
  averageHints: number | null;
  averageTakebacks: number | null;
  assistedShare: number | null;
}

export interface BotStats {
  range: BotStatsRange;
  from: string;
  totals: BotGroupStats;
  /** Most played first. */
  byOpponent: (BotGroupStats & { characterId: string | null; level: number | null })[];
  perDay: { start: number; games: number }[];
}

export async function getBotStats(
  range: BotStatsRange,
  utcOffsetMinutes: number,
  now = Date.now(),
): Promise<BotStats> {
  const from = new Date(now - BOT_STATS_RANGES[range] * DAY_MS);
  const { byOpponent, perDay } = await getInsightsRepository().getBotGames(from, utcOffsetMinutes);
  const totals = byOpponent.reduce<Omit<BotOpponentTotals, 'characterId' | 'level'>>(
    (sum, row) => ({
      games: sum.games + row.games,
      aborted: sum.aborted + row.aborted,
      playerWins: sum.playerWins + row.playerWins,
      botWins: sum.botWins + row.botWins,
      draws: sum.draws + row.draws,
      hintsUsed: sum.hintsUsed + row.hintsUsed,
      takebacks: sum.takebacks + row.takebacks,
      assisted: sum.assisted + row.assisted,
    }),
    {
      games: 0,
      aborted: 0,
      playerWins: 0,
      botWins: 0,
      draws: 0,
      hintsUsed: 0,
      takebacks: 0,
      assisted: 0,
    },
  );
  return {
    range,
    from: from.toISOString(),
    totals: withRates(totals),
    byOpponent: byOpponent
      .map((row) => ({ ...withRates(row), characterId: row.characterId, level: row.level }))
      .sort(
        (a, b) =>
          b.games - a.games ||
          (a.characterId ?? '').localeCompare(b.characterId ?? '') ||
          (a.level ?? 0) - (b.level ?? 0),
      ),
    perDay,
  };
}

function withRates(counts: Omit<BotOpponentTotals, 'characterId' | 'level'>): BotGroupStats {
  const per = (value: number) => (counts.games === 0 ? null : value / counts.games);
  return {
    games: counts.games,
    aborted: counts.aborted,
    playerWins: counts.playerWins,
    botWins: counts.botWins,
    draws: counts.draws,
    hintsUsed: counts.hintsUsed,
    takebacks: counts.takebacks,
    assisted: counts.assisted,
    completionRate: per(counts.games - counts.aborted),
    abortRate: per(counts.aborted),
    averageHints: per(counts.hintsUsed),
    averageTakebacks: per(counts.takebacks),
    assistedShare: per(counts.assisted),
  };
}
