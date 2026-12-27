/**
 * Finished games: the `games` and `moves` tables (src/db/schema/).
 *
 * The rest of the app calls it through getGamesRepository(). It runs against Postgres; tests
 * replace it with an in-memory one (setGamesRepository, see tests/support/memory-repositories.ts),
 * so they run without a database.
 */
import { and, asc, desc, eq, inArray, isNotNull, isNull, ne, or, sql, type SQL } from 'drizzle-orm';
import { getDb } from '../db/client.js';
import {
  games,
  moves,
  type GameRow,
  type MoveRow,
  type NewGameRow,
  type NewMoveRow,
} from '../db/schema/index.js';
import type { PlayerStats } from '../game/types.js';

/** Which games to list, from the account's side. 'draw' leaves out aborted games (no result). */
export type ResultFilter = 'all' | 'win' | 'loss' | 'draw';

/** Games against people, against the computer, or both (#62). */
export type OpponentFilter = 'all' | 'human' | 'bot';

/** The record is kept against people or against the computer, never mixed (#62). */
export type StatsOpponent = Exclude<OpponentFilter, 'all'>;

/** Where finished games are stored. */
export interface GamesRepository {
  /** Save a finished game and its moves (none for some games), all or nothing. */
  insertFinishedGame(game: NewGameRow, gameMoves: NewMoveRow[]): Promise<void>;
  /**
   * One page of the account's saved games, newest first (by when they ended), and how many
   * games match the filter in total (for the page count).
   */
  listSavedGamesOf(
    userId: string,
    options: { result: ResultFilter; opponent: OpponentFilter; limit: number; offset: number },
  ): Promise<{ rows: GameRow[]; total: number }>;
  /**
   * One saved game the account played, with its moves in order (none if no move was played).
   * undefined if there is no such game OR the account didn't play in it: other people's games
   * look the same as missing ones.
   */
  findSavedGameOf(
    userId: string,
    gameId: string,
  ): Promise<{ game: GameRow; moves: MoveRow[] } | undefined>;
  /**
   * Wins, losses and draws over the account's saved games against people or the computer.
   * Aborted games (no result) and assisted ones (takebacks or hints, #94/#142) don't count.
   */
  getStatsOf(userId: string, opponent: StatsOpponent): Promise<PlayerStats>;
  /**
   * A saved game with its moves, for anyone (#202): undefined if there is none. The caller decides
   * who may see it (public, or one of its players).
   */
  findSavedGame(gameId: string): Promise<{ game: GameRow; moves: MoveRow[] } | undefined>;
  /**
   * The account's PUBLIC saved games (#202), newest first (by ended_at, then id), at most
   * `limit`, after the keyset `after` (the last game of the page before) if given.
   */
  listPublicGamesOf(
    userId: string,
    options: { limit: number; after?: GameKey },
  ): Promise<GameRow[]>;
  /**
   * Deleting an account (GitHub issue #17), step 1, before its row is deleted: the ids of its
   * saved games, while they still point to it. Reads only. (PR #214 review)
   */
  findGamesToDetach(userId: string): Promise<GamesToDetach>;
  /**
   * Step 2, after the account row is gone (the database has cleared its user ids: `on delete set
   * null`), in one transaction: `botGameIds` deleted (their moves with them), the side's name
   * becomes `name` in `whiteGameIds` / `blackGameIds`. Returns how many were renamed and deleted.
   */
  detachGames(games: GamesToDetach, name: string): Promise<{ renamed: number; deleted: number }>;
}

/** A deleted account's saved games, by game id (GitHub issue #17). */
export interface GamesToDetach {
  /** Its games against the computer: deleted. */
  botGameIds: string[];
  /** Its games against people where it played white / black: that side renamed. */
  whiteGameIds: string[];
  blackGameIds: string[];
}

/** Where a page of games ends: its last game's end time and id (keyset paging, #202). */
export interface GameKey {
  endedAt: Date;
  id: string;
}

// ── Postgres ─────────────────────────────────────────────────────────────────

/** "This user played white or black" (uses the two user id indexes). */
const buildPlayedByCondition = (userId: string) =>
  or(eq(games.whiteUserId, userId), eq(games.blackUserId, userId));

/** The user's color in each game: white if they are white_user_id, else black. */
const buildColorOfUser = (userId: string) =>
  sql`case when ${games.whiteUserId} = ${userId} then 'white'::color else 'black'::color end`;

/** The SQL condition for a result filter (undefined = no condition). */
function buildResultCondition(userId: string, result: ResultFilter): SQL | undefined {
  const myColor = buildColorOfUser(userId);
  switch (result) {
    case 'all':
      return undefined;
    case 'win':
      return sql`${games.winner} = ${myColor}`;
    case 'loss':
      return sql`${games.winner} <> ${myColor}`; // a draw (null) is neither equal nor unequal
    case 'draw':
      return and(isNull(games.winner), ne(games.endReason, 'aborted'));
  }
}

/** The SQL condition for an opponent filter: a bot game has a bot_color (undefined = all). */
function buildOpponentCondition(opponent: OpponentFilter): SQL | undefined {
  switch (opponent) {
    case 'all':
      return undefined;
    case 'human':
      return isNull(games.botColor);
    case 'bot':
      return isNotNull(games.botColor);
  }
}

/** The real implementation (exported for its own tests, tests/db/). */
export const postgresGamesRepository: GamesRepository = {
  // The game and its moves in ONE transaction: everything is saved or nothing is.
  async insertFinishedGame(game, gameMoves) {
    await getDb().transaction(async (tx) => {
      await tx.insert(games).values(game);
      if (gameMoves.length > 0) await tx.insert(moves).values(gameMoves);
    });
  },

  // Two queries (the page, the count), run together.
  async listSavedGamesOf(userId, { result, opponent, limit, offset }) {
    const where = and(
      buildPlayedByCondition(userId),
      buildResultCondition(userId, result),
      buildOpponentCondition(opponent),
    );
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
        .where(and(eq(games.id, gameId), buildPlayedByCondition(userId))),
      getDb().select().from(moves).where(eq(moves.gameId, gameId)).orderBy(asc(moves.ply)),
    ]);
    if (!game) return undefined;
    return { game, moves: gameMoves };
  },

  // One query, counted by Postgres.
  async getStatsOf(userId, opponent) {
    const myColor = buildColorOfUser(userId);
    const [counts] = await getDb()
      .select({
        played: sql<number>`count(*)::int`,
        wins: sql<number>`(count(*) filter (where ${games.winner} = ${myColor}))::int`,
        draws: sql<number>`(count(*) filter (where ${games.winner} is null))::int`,
      })
      .from(games)
      .where(
        and(
          buildPlayedByCondition(userId),
          buildOpponentCondition(opponent),
          ne(games.endReason, 'aborted'),
          eq(games.assisted, false),
        ),
      );
    const { played, wins, draws } = counts ?? { played: 0, wins: 0, draws: 0 };
    return { played, wins, losses: played - wins - draws, draws };
  },

  async findSavedGame(gameId) {
    const [[game], gameMoves] = await Promise.all([
      getDb().select().from(games).where(eq(games.id, gameId)),
      getDb().select().from(moves).where(eq(moves.gameId, gameId)).orderBy(asc(moves.ply)),
    ]);
    if (!game) return undefined;
    return { game, moves: gameMoves };
  },

  // One query per seat, run together, each an index range scan on its partial index
  // (games_white_public_ended_idx / games_black_public_ended_idx, DECISIONS Step 103); the two
  // are merged here. An account never sits on both sides of one game, so nothing repeats.
  async listPublicGamesOf(userId, { limit, after }) {
    const pageOf = (seat: typeof games.whiteUserId | typeof games.blackUserId) =>
      getDb()
        .select()
        .from(games)
        .where(
          and(
            eq(seat, userId),
            eq(games.visibility, 'public'),
            after
              ? sql`(${games.endedAt}, ${games.id}) < (${after.endedAt.toISOString()}::timestamptz, ${after.id})`
              : undefined,
          ),
        )
        .orderBy(desc(games.endedAt), desc(games.id))
        .limit(limit);
    const [asWhite, asBlack] = await Promise.all([
      pageOf(games.whiteUserId),
      pageOf(games.blackUserId),
    ]);
    return [...asWhite, ...asBlack].sort(newestFirst).slice(0, limit);
  },

  async findGamesToDetach(userId) {
    const rows = await getDb()
      .select({ id: games.id, whiteUserId: games.whiteUserId, botColor: games.botColor })
      .from(games)
      .where(buildPlayedByCondition(userId));
    const found: GamesToDetach = { botGameIds: [], whiteGameIds: [], blackGameIds: [] };
    for (const row of rows) {
      if (row.botColor) found.botGameIds.push(row.id);
      else if (row.whiteUserId === userId) found.whiteGameIds.push(row.id);
      else found.blackGameIds.push(row.id);
    }
    return found;
  },

  // Three statements in one transaction: all of it happens or none of it. An empty list skips
  // its statement (no `in ()`).
  async detachGames({ botGameIds, whiteGameIds, blackGameIds }, name) {
    return getDb().transaction(async (tx) => {
      const deleted =
        botGameIds.length === 0
          ? []
          : await tx.delete(games).where(inArray(games.id, botGameIds)).returning({ id: games.id });
      const asWhite =
        whiteGameIds.length === 0
          ? []
          : await tx
              .update(games)
              .set({ whiteName: name })
              .where(inArray(games.id, whiteGameIds))
              .returning({ id: games.id });
      const asBlack =
        blackGameIds.length === 0
          ? []
          : await tx
              .update(games)
              .set({ blackName: name })
              .where(inArray(games.id, blackGameIds))
              .returning({ id: games.id });
      return { renamed: asWhite.length + asBlack.length, deleted: deleted.length };
    });
  },
};

/** Newest first by end time, then by id: the order of the profile list and its keyset. */
export function newestFirst(a: GameKey, b: GameKey): number {
  const byTime = b.endedAt.getTime() - a.endedAt.getTime();
  if (byTime !== 0) return byTime;
  return a.id < b.id ? 1 : a.id > b.id ? -1 : 0;
}

// ── The active implementation ────────────────────────────────────────────────

let repository: GamesRepository = postgresGamesRepository;

/** Replace where finished games are stored (tests use an in-memory one). */
export function setGamesRepository(replacement: GamesRepository): void {
  repository = replacement;
}

/** The active repository: `getGamesRepository().getStatsOf(userId)`. */
export const getGamesRepository = (): GamesRepository => repository;
