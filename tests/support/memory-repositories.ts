/**
 * In-memory repositories for tests: the same functions as the Postgres ones in
 * src/repositories/, with the same rules (unique username and email; past games filtered,
 * newest first, counted), kept in plain arrays and Maps.
 *
 * tests/setup-repositories.ts installs them before every test file, so no test touches a
 * database. They test the services' rules; the SQL itself needs a real (test) database.
 */
import { randomUUID } from 'node:crypto';
import type {
  AdminUserRow,
  GameRow,
  NewGameRow,
  NewMoveRow,
  RefreshTokenRow,
  UserRow,
} from '../../src/db/schema/index.js';
import type { AdminUsersRepository } from '../../src/repositories/admin-users.repository.js';
import type {
  GamesRepository,
  OpponentFilter,
  ResultFilter,
} from '../../src/repositories/games.repository.js';
import {
  BUCKET_SECONDS,
  type ActivityBucket,
  type InsightTotals,
  type InsightsRepository,
} from '../../src/repositories/insights.repository.js';
import type { RefreshTokenKey } from '../../src/lib/auth/tokens.js';
import type { RefreshTokensRepository } from '../../src/repositories/refresh-tokens.repository.js';
import {
  createEmailTakenError,
  createUsernameTakenError,
  type UsersRepository,
} from '../../src/repositories/users.repository.js';

// ── Accounts ─────────────────────────────────────────────────────────────────

const accounts = new Map<string, UserRow>();

export const memoryUsersRepository: UsersRepository = {
  async findUserById(id) {
    return accounts.get(id);
  },
  async findUserByUsername(username) {
    return [...accounts.values()].find((u) => u.username === username);
  },
  async findUserByEmail(email) {
    return [...accounts.values()].find((u) => u.email === email);
  },
  async findUserByLogin(login) {
    return [...accounts.values()].find((u) => u.username === login || u.email === login);
  },
  async createUser(input) {
    const all = [...accounts.values()];
    if (all.some((u) => u.username === input.username)) throw createUsernameTakenError();
    if (all.some((u) => u.email === input.email)) throw createEmailTakenError();
    const now = new Date();
    // The better-auth columns (#130) get the database's defaults, as the old sign-up leaves them.
    const user: UserRow = {
      id: randomUUID(),
      ...input,
      name: '',
      emailVerified: false,
      image: null,
      displayUsername: null,
      createdAt: now,
      updatedAt: now,
    };
    accounts.set(user.id, user);
    return user;
  },
};

/** Forget every account. */
export function clearUsers(): void {
  accounts.clear();
}

// ── Admin accounts ───────────────────────────────────────────────────────────

const admins = new Map<string, AdminUserRow>();

export const memoryAdminUsersRepository: AdminUsersRepository = {
  async findAdminById(id) {
    return admins.get(id);
  },
  async findAdminByLogin(login) {
    return [...admins.values()].find((a) => a.username === login || a.email === login);
  },
  async createAdmin(input) {
    const admin: AdminUserRow = { id: randomUUID(), createdAt: new Date(), ...input };
    admins.set(admin.id, admin);
  },
};

/** Forget every admin (also: "the admin was deleted"). */
export function clearAdmins(): void {
  admins.clear();
}

// ── Refresh tokens ───────────────────────────────────────────────────────────

let logins: RefreshTokenRow[] = [];

const findLogin = ({ userId, tokenId }: RefreshTokenKey, now: Date) =>
  logins.find((r) => r.userId === userId && r.tokenId === tokenId && r.expiresAt > now);

export const memoryRefreshTokensRepository: RefreshTokensRepository = {
  async insert(key, expiresAt) {
    logins.push({ ...key, expiresAt });
  },
  async renew(key, { newTokenId, now, expiresAt }) {
    const row = findLogin(key, now);
    if (!row) return undefined;
    Object.assign(row, { tokenId: newTokenId, expiresAt });
    return accounts.get(key.userId)?.username;
  },
  async remove({ userId, tokenId }) {
    const before = logins.length;
    logins = logins.filter((r) => r.userId !== userId || r.tokenId !== tokenId);
    return logins.length < before;
  },
  async removeExpiredTokens(userId, now) {
    logins = logins.filter((row) => row.userId !== userId || row.expiresAt > now);
  },
};

/** The logins now stored. */
export function savedLogins(): RefreshTokenRow[] {
  return logins;
}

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
    const users = [...accounts.values()];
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
    for (const user of accounts.values()) {
      if (user.createdAt >= from) at(startOf(user.createdAt)).signups++;
    }
    return [...byStart.values()]
      .map(({ players, ...entry }) => ({ ...entry, activePlayers: players.size }))
      .sort((a, b) => a.start - b.start);
  },
};
