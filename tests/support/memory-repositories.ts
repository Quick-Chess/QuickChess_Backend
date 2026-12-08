/**
 * In-memory repositories for tests: the same functions as the Postgres ones in
 * src/repositories/, with the same rules (unique username and email; past games filtered,
 * newest first, counted), kept in plain arrays and Maps.
 *
 * tests/setup-repositories.ts installs them before every test file, so no test touches a
 * database. They test the services' rules; the SQL itself needs a real (test) database.
 */
import { randomUUID } from 'node:crypto';
import type { GameRow, NewGameRow, NewMoveRow, UserRow } from '../../src/db/schema/index.js';
import type { GamesRepository, ResultFilter } from '../../src/repositories/games.repository.js';
import {
  emailTaken,
  usernameTaken,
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
  async createUser(input) {
    const all = [...accounts.values()];
    if (all.some((u) => u.username === input.username)) throw usernameTaken();
    if (all.some((u) => u.email === input.email)) throw emailTaken();
    const now = new Date();
    const user: UserRow = { id: randomUUID(), ...input, createdAt: now, updatedAt: now };
    accounts.set(user.id, user);
    return user;
  },
};

/** Forget every account. */
export function clearUsers(): void {
  accounts.clear();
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
  };
}

/** The saved games this user played in. */
function rowsOf(userId: string): GameRow[] {
  return saved
    .map(({ game }) => toRow(game))
    .filter((g) => g.whiteUserId === userId || g.blackUserId === userId);
}

/** The result of a saved game for this user (Postgres does this in SQL). */
function outcomeIn(game: GameRow, userId: string): Exclude<ResultFilter, 'all'> {
  if (game.winner === null) return 'draw';
  const myColor = game.whiteUserId === userId ? 'white' : 'black';
  return game.winner === myColor ? 'win' : 'loss';
}

export const memoryGamesRepository: GamesRepository = {
  // Stores exactly what the service passed in, so tests can check it (savedGames()).
  async insertFinishedGame(game, gameMoves) {
    saved.push({ game, moves: gameMoves });
  },

  async listSavedGamesOf(userId, { result, limit, offset }) {
    const matching = rowsOf(userId)
      .filter((g) => result === 'all' || outcomeIn(g, userId) === result)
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

  async statsOf(userId) {
    const mine = rowsOf(userId);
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
