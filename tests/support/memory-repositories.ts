/**
 * In-memory repositories for tests: the same functions as the Postgres ones in
 * src/repositories/, with the same rules (past games filtered, newest first, counted), kept in
 * plain arrays and Maps.
 *
 * tests/setup-repositories.ts installs them before every test file, so no test touches a
 * database. They test the services' rules; the SQL itself needs a real (test) database.
 *
 * Accounts and sessions are better-auth's (GitHub issue #131), on its own in-memory store:
 * support/test-auth.ts. clearUsers is re-exported from there for the tests that import it here.
 */
import type { GameRow, NewGameRow, NewMoveRow } from '../../src/db/schema/index.js';
import {
  newestFirst,
  type GamesRepository,
  type GamesToDetach,
  type OpponentFilter,
  type ResultFilter,
} from '../../src/repositories/games.repository.js';
import {
  BUCKET_SECONDS,
  type ActivityBucket,
  type BotOpponentTotals,
  type InsightTotals,
  type InsightsRepository,
} from '../../src/repositories/insights.repository.js';
import { storedUsers } from './test-auth.js';

export { clearUsers } from './test-auth.js';

// ── Finished games ───────────────────────────────────────────────────────────

const saved: { game: NewGameRow; moves: NewMoveRow[] }[] = [];

/** A saved game as a full row (what was inserted, with the optional columns filled in). */
function toRow(game: NewGameRow): GameRow {
  return {
    ...game,
    whiteUserId: game.whiteUserId ?? null,
    blackUserId: game.blackUserId ?? null,
    winner: game.winner ?? null,
    rematchOf: game.rematchOf ?? null,
    // The column defaults, as Postgres fills them (#60).
    botColor: game.botColor ?? null,
    botLevel: game.botLevel ?? null,
    botElo: game.botElo ?? null,
    botMovetimeMs: game.botMovetimeMs ?? null,
    engineVersion: game.engineVersion ?? null,
    botCharacterId: game.botCharacterId ?? null,
    takebackCount: game.takebackCount ?? 0,
    hintsUsed: game.hintsUsed ?? 0,
    hintPlies: game.hintPlies ?? [],
    assisted: game.assisted ?? false,
    visibility: game.visibility ?? 'private',
  };
}

/** The saved games this user played in. */
function rowsOf(userId: string): GameRow[] {
  return saved
    .map(({ game }) => toRow(game))
    .filter((g) => g.whiteUserId === userId || g.blackUserId === userId);
}

/** The result of a saved game for this user (Postgres does this in SQL). */
function outcomeIn(game: GameRow, userId: string): Exclude<ResultFilter, 'all'> | 'aborted' {
  if (game.endReason === 'aborted') return 'aborted';
  if (game.winner === null) return 'draw';
  const myColor = game.whiteUserId === userId ? 'white' : 'black';
  return game.winner === myColor ? 'win' : 'loss';
}

/** People or the computer: a bot game has a bot color (Postgres does this in SQL). */
function matchesOpponent(game: GameRow, opponent: OpponentFilter): boolean {
  if (opponent === 'all') return true;
  return (game.botColor !== null) === (opponent === 'bot');
}

export const memoryGamesRepository: GamesRepository = {
  // Stores exactly what the service passed in, so tests can check it (savedGames()).
  async insertFinishedGame(game, gameMoves) {
    saved.push({ game, moves: gameMoves });
  },

  async listSavedGamesOf(userId, { result, opponent, limit, offset }) {
    const matching = rowsOf(userId)
      .filter((g) => result === 'all' || outcomeIn(g, userId) === result)
      .filter((g) => matchesOpponent(g, opponent))
      .sort((a, b) => b.endedAt.getTime() - a.endedAt.getTime()); // newest first
    return { rows: matching.slice(offset, offset + limit), total: matching.length };
  },

  async findSavedGameOf(userId, gameId) {
    const found = saved.find(({ game }) => game.id === gameId);
    if (!found) return undefined;
    const game = toRow(found.game);
    if (game.whiteUserId !== userId && game.blackUserId !== userId) return undefined;
    return { game, moves: found.moves.map((m) => ({ ...m, promotion: m.promotion ?? null })) };
  },

  async getStatsOf(userId, opponent) {
    const mine = rowsOf(userId).filter(
      (g) => matchesOpponent(g, opponent) && g.endReason !== 'aborted' && !g.assisted,
    );
    const wins = mine.filter((g) => outcomeIn(g, userId) === 'win').length;
    const draws = mine.filter((g) => g.winner === null).length;
    return { played: mine.length, wins, losses: mine.length - wins - draws, draws };
  },

  async findSavedGame(gameId) {
    const found = saved.find(({ game }) => game.id === gameId);
    if (!found) return undefined;
    return {
      game: toRow(found.game),
      moves: found.moves.map((m) => ({ ...m, promotion: m.promotion ?? null })),
    };
  },

  async listPublicGamesOf(userId, { limit, after }) {
    return rowsOf(userId)
      .filter((g) => g.visibility === 'public')
      .filter((g) => !after || newestFirst(g, after) > 0) // strictly after the keyset
      .sort(newestFirst)
      .slice(0, limit);
  },

  async findGamesToDetach(userId) {
    const found: GamesToDetach = { botGameIds: [], whiteGameIds: [], blackGameIds: [] };
    for (const { game } of saved) {
      if (game.whiteUserId !== userId && game.blackUserId !== userId) continue;
      if (game.botColor) found.botGameIds.push(game.id);
      else if (game.whiteUserId === userId) found.whiteGameIds.push(game.id);
      else found.blackGameIds.push(game.id);
    }
    return found;
  },

  async detachGames({ botGameIds, whiteGameIds, blackGameIds }, name) {
    let renamed = 0;
    let deleted = 0;
    for (let i = saved.length - 1; i >= 0; i--) {
      const entry = saved[i]!;
      const { id } = entry.game;
      if (botGameIds.includes(id)) {
        saved.splice(i, 1);
        deleted++;
      } else if (whiteGameIds.includes(id)) {
        entry.game = { ...entry.game, whiteName: name };
        renamed++;
      } else if (blackGameIds.includes(id)) {
        entry.game = { ...entry.game, blackName: name };
        renamed++;
      }
    }
    return { renamed, deleted };
  },
};

/** What insertFinishedGame received, oldest first. */
export function savedGames(): readonly { game: NewGameRow; moves: NewMoveRow[] }[] {
  return saved;
}

/** Forget every saved game. */
export function clearSavedGames(): void {
  saved.length = 0;
}

// ── Insights (GitHub issue #106) ─────────────────────────────────────────────

const DAY_MS = 24 * 60 * 60 * 1000;

function median(values: number[]): number {
  const sorted = [...values].sort((a, b) => a - b);
  const middle = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1 ? sorted[middle]! : (sorted[middle - 1]! + sorted[middle]!) / 2;
}

function seatsOf(game: GameRow): string[] {
  return [game.whiteUserId, game.blackUserId].filter((id): id is string => id !== null);
}

/** The same numbers as the Postgres queries, over the in-memory accounts and saved games. */
export const memoryInsightsRepository: InsightsRepository = {
  async getTotals(now) {
    const since = (days: number) => new Date(now.getTime() - days * DAY_MS);
    const users = storedUsers();
    const games = saved.map(({ game }) => toRow(game));
    const inLast = (days: number) => games.filter((g) => g.startedAt >= since(days));
    const players = (list: GameRow[]) => new Set(list.flatMap(seatsOf));
    const month = inLast(30);
    const played = month.filter((g) => g.moveCount > 0);
    const minutes = played.map((g) => (g.endedAt.getTime() - g.startedAt.getTime()) / 60_000);
    const endReasons30d: InsightTotals['endReasons30d'] = {};
    for (const g of month) endReasons30d[g.endReason] = (endReasons30d[g.endReason] ?? 0) + 1;
    const before = games.filter((g) => g.startedAt < since(7));
    const returning = [...players(inLast(7))].filter((id) =>
      before.some((g) => seatsOf(g).includes(id)),
    );
    const average = (values: number[]) => values.reduce((s, v) => s + v, 0) / values.length;
    return {
      accounts: {
        total: users.length,
        new24h: users.filter((u) => u.createdAt >= since(1)).length,
        new7d: users.filter((u) => u.createdAt >= since(7)).length,
        new30d: users.filter((u) => u.createdAt >= since(30)).length,
      },
      games: { last24h: inLast(1).length, last7d: inLast(7).length, last30d: month.length },
      activePlayers: {
        last24h: players(inLast(1)).size,
        last7d: players(inLast(7)).size,
        last30d: players(month).size,
      },
      returningPlayers7d: returning.length,
      results30d: {
        white: month.filter((g) => g.winner === 'white').length,
        black: month.filter((g) => g.winner === 'black').length,
        draw: month.filter((g) => g.winner === null).length,
      },
      endReasons30d,
      length30d:
        played.length === 0
          ? null
          : {
              averageMoves: average(played.map((g) => g.moveCount)),
              medianMoves: median(played.map((g) => g.moveCount)),
              averageMinutes: average(minutes),
              medianMinutes: median(minutes),
            },
      rematches30d: month.filter((g) => g.rematchOf !== null).length,
    };
  },

  async getActivity(from, bucket, utcOffsetMinutes) {
    const step = BUCKET_SECONDS[bucket];
    const offset = utcOffsetMinutes * 60;
    const startOf = (date: Date) =>
      Math.floor((date.getTime() / 1000 + offset) / step) * step - offset;
    const byStart = new Map<number, ActivityBucket & { players: Set<string> }>();
    const at = (start: number) => {
      let entry = byStart.get(start);
      if (!entry) {
        entry = { start, games: 0, signups: 0, activePlayers: 0, players: new Set() };
        byStart.set(start, entry);
      }
      return entry;
    };
    for (const { game } of saved) {
      const row = toRow(game);
      if (row.startedAt < from) continue;
      const entry = at(startOf(row.startedAt));
      entry.games++;
      for (const id of seatsOf(row)) entry.players.add(id);
    }
    for (const user of storedUsers()) {
      if (user.createdAt >= from) at(startOf(user.createdAt)).signups++;
    }
    return [...byStart.values()]
      .map(({ players, ...entry }) => ({ ...entry, activePlayers: players.size }))
      .sort((a, b) => a.start - b.start);
  },

  async getBotGames(from, utcOffsetMinutes) {
    const step = BUCKET_SECONDS.day;
    const offset = utcOffsetMinutes * 60;
    const startOf = (date: Date) =>
      Math.floor((date.getTime() / 1000 + offset) / step) * step - offset;
    const rows = saved.map(({ game }) => toRow(game));
    const games = rows.filter((g) => g.botColor !== null && g.startedAt >= from);
    const byOpponent = new Map<string, BotOpponentTotals>();
    const perDay = new Map<number, number>();
    for (const g of games) {
      const key = `${g.botCharacterId}|${g.botLevel}`;
      let entry = byOpponent.get(key);
      if (!entry) {
        entry = {
          characterId: g.botCharacterId,
          level: g.botLevel,
          games: 0,
          aborted: 0,
          playerWins: 0,
          botWins: 0,
          draws: 0,
          hintsUsed: 0,
          takebacks: 0,
          assisted: 0,
        };
        byOpponent.set(key, entry);
      }
      entry.games++;
      if (g.endReason === 'aborted') entry.aborted++;
      else if (g.winner === null) entry.draws++;
      else if (g.winner === g.botColor) entry.botWins++;
      else entry.playerWins++;
      entry.hintsUsed += g.hintsUsed;
      entry.takebacks += g.takebackCount;
      if (g.assisted) entry.assisted++;
      const day = startOf(g.startedAt);
      perDay.set(day, (perDay.get(day) ?? 0) + 1);
    }
    return {
      byOpponent: [...byOpponent.values()],
      perDay: [...perDay.entries()]
        .map(([start, count]) => ({ start, games: count }))
        .sort((a, b) => a.start - b.start),
    };
  },
};
