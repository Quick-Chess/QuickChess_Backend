/**
 * Finished games: the `games` and `moves` tables (src/db/schema/).
 *
 * The rest of the app only uses the functions exported here. They run against Postgres;
 * tests replace the implementation with an in-memory one (setGamesRepository, see
 * tests/support/memory-repositories.ts), so they run without a database.
 */
import { and, asc, desc, eq, isNull, or, sql, type SQL } from 'drizzle-orm';
import { getDb } from '../db/client.js';
import { PG_FOREIGN_KEY_VIOLATION, pgErrorOf } from '../db/errors.js';
import {
  games,
  moves,
  type GameRow,
  type MoveRow,
  type NewGameRow,
  type NewMoveRow,
} from '../db/schema/index.js';
import type { PlayerStats } from '../game/types.js';

/** Which games to list, from the account's side. */
export type ResultFilter = 'all' | 'win' | 'loss' | 'draw';

/** Where finished games are stored. */
export interface GamesRepository {
  /**
   * Save a finished game and its moves (none for some games), all or nothing. `rematchOf`
   * must point to a saved game; if that earlier game was never saved, the link is dropped.
   */
  insertFinishedGame(game: NewGameRow, gameMoves: NewMoveRow[]): Promise<void>;
  /**
   * One page of the account's saved games, newest first (by when they ended), and how many
   * games match the filter in total (for the page count).
   */
  listSavedGamesOf(
    userId: string,
    options: { result: ResultFilter; limit: number; offset: number },
  ): Promise<{ rows: GameRow[]; total: number }>;
  /**
   * One saved game the account played, with its moves in order (none if they weren't saved).
   * undefined if there is no such game OR the account didn't play in it: other people's games
   * look the same as missing ones.
   */
  findSavedGameOf(
    userId: string,
    gameId: string,
  ): Promise<{ game: GameRow; moves: MoveRow[] } | undefined>;
  /** Wins, losses and draws over the account's saved games. */
  statsOf(userId: string): Promise<PlayerStats>;
}

// ── Postgres ─────────────────────────────────────────────────────────────────

// drizzle-kit's name for the games.rematch_of → games.id link (see the migration SQL).
const REMATCH_OF_FK = 'games_rematch_of_games_id_fk';

/** The game and its moves in ONE transaction: everything is saved or nothing is. */
async function insertGame(game: NewGameRow, gameMoves: NewMoveRow[]): Promise<void> {
  await getDb().transaction(async (tx) => {
    await tx.insert(games).values(game);
    if (gameMoves.length > 0) await tx.insert(moves).values(gameMoves);
  });
}

/** "This user played white or black" (uses the two user id indexes). */
const playedBy = (userId: string) =>
  or(eq(games.whiteUserId, userId), eq(games.blackUserId, userId));

/** The user's color in each game: white if they are white_user_id, else black. */
const colorOfUser = (userId: string) =>
  sql`case when ${games.whiteUserId} = ${userId} then 'white'::color else 'black'::color end`;

/** The SQL condition for a result filter (undefined = no condition). */
function resultCondition(userId: string, result: ResultFilter): SQL | undefined {
  const myColor = colorOfUser(userId);
  switch (result) {
    case 'all':
      return undefined;
    case 'win':
      return sql`${games.winner} = ${myColor}`;
    case 'loss':
      return sql`${games.winner} <> ${myColor}`; // a draw (null) is neither equal nor unequal
    case 'draw':
      return isNull(games.winner);
  }
}

const postgresGamesRepository: GamesRepository = {
  async insertFinishedGame(game, gameMoves) {
    try {
      await insertGame(game, gameMoves);
    } catch (error) {
      const pg = pgErrorOf(error);
      if (
        pg?.code === PG_FOREIGN_KEY_VIOLATION &&
        pg.constraint === REMATCH_OF_FK &&
        game.rematchOf
      ) {
        await insertGame({ ...game, rematchOf: null }, gameMoves);
        return;
      }
      throw error;
    }
  },

  // Two queries (the page, the count), run together.
  async listSavedGamesOf(userId, { result, limit, offset }) {
    const where = and(playedBy(userId), resultCondition(userId, result));
    const [rows, [counted]] = await Promise.all([
      getDb()
        .select()
        .from(games)
        .where(where)
        .orderBy(desc(games.endedAt), desc(games.id)) // id: a fixed order for equal times
        .limit(limit)
        .offset(offset),
      getDb()
        .select({ total: sql<number>`count(*)::int` })
        .from(games)
        .where(where),
    ]);
    return { rows, total: counted?.total ?? 0 };
  },

  // The game and its moves, run together (one round trip instead of two). If the game isn't
  // the account's, the moves read are simply not returned.
  async findSavedGameOf(userId, gameId) {
    const [[game], gameMoves] = await Promise.all([
      getDb()
        .select()
        .from(games)
        .where(and(eq(games.id, gameId), playedBy(userId))),
      getDb().select().from(moves).where(eq(moves.gameId, gameId)).orderBy(asc(moves.ply)),
    ]);
    if (!game) return undefined;
    return { game, moves: gameMoves };
  },

  // One query, counted by Postgres.
  async statsOf(userId) {
    const myColor = colorOfUser(userId);
    const [counts] = await getDb()
      .select({
        played: sql<number>`count(*)::int`,
        wins: sql<number>`(count(*) filter (where ${games.winner} = ${myColor}))::int`,
        draws: sql<number>`(count(*) filter (where ${games.winner} is null))::int`,
      })
      .from(games)
      .where(playedBy(userId));
    const { played, wins, draws } = counts ?? { played: 0, wins: 0, draws: 0 };
    return { played, wins, losses: played - wins - draws, draws };
  },
};

// ── The active implementation ────────────────────────────────────────────────

let repository: GamesRepository = postgresGamesRepository;

/** Replace where finished games are stored (tests use an in-memory one). */
export function setGamesRepository(replacement: GamesRepository): void {
  repository = replacement;
}

export const insertFinishedGame = (game: NewGameRow, gameMoves: NewMoveRow[]) =>
  repository.insertFinishedGame(game, gameMoves);
export const listSavedGamesOf = (
  userId: string,
  options: { result: ResultFilter; limit: number; offset: number },
) => repository.listSavedGamesOf(userId, options);
export const findSavedGameOf = (userId: string, gameId: string) =>
  repository.findSavedGameOf(userId, gameId);
export const statsOf = (userId: string) => repository.statsOf(userId);
