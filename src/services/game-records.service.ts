/**
 * Saving finished games to the database: the game row + every move (with the clock after
 * each move).
 *
 * Called once, when a game finishes; the game leaves server memory at the same time (GitHub
 * issue #177). Saving runs in the background: the players never wait for the database, and a
 * failed save is logged and does not affect the game. Shutdown waits for saves still running.
 *
 * Also the reading side: an account's past games (the list and one game for the replay) and
 * its win/loss record.
 */
import { findPgError, PG_FOREIGN_KEY_VIOLATION, PG_UNIQUE_VIOLATION } from '../db/errors.js';
import { hasOneRealPlayer, isBotPlayerId } from '../game/bot.js';
import { isAssisted } from '../game/clock.js';
import { generateGameId } from '../game/game-id.js';
import type { GameRow, NewGameRow, NewMoveRow } from '../db/schema/index.js';
import type {
  BotView,
  Color,
  Game,
  GameVisibility,
  Outcome,
  PastGame,
  PastGameSummary,
  PastGamesPage,
  Player,
  PlayerStats,
  PromotionPiece,
} from '../game/types.js';
import { NotFoundError } from '../lib/errors/index.js';
import { logger } from '../lib/logger/index.js';
import {
  getGamesRepository,
  type OpponentFilter,
  type ResultFilter,
  type StatsOpponent,
} from '../repositories/games.repository.js';

const recordsLogger = logger.child({ service: 'game-records' });

// Saves still running, so shutdown can wait for them before closing the database.
const savesInProgress = new Set<Promise<boolean>>();

/** Saves the game; if its id is already taken by a saved game, saves it under a fresh id. Returns the id used. */
async function insertFinishedGameOnce(
  repo: ReturnType<typeof getGamesRepository>,
  row: NewGameRow,
  moveRows: NewMoveRow[],
): Promise<string> {
  try {
    await repo.insertFinishedGame(row, moveRows);
    return row.id;
  } catch (error) {
    const pg = findPgError(error);
    if (pg?.code !== PG_UNIQUE_VIOLATION || pg.constraint !== 'games_pkey') throw error;
    const retryId = generateGameId();
    recordsLogger.error('game id already saved; saving under a fresh id', {
      gameId: row.id,
      retryId,
      err: error,
    });
    await repo.insertFinishedGame(
      { ...row, id: retryId },
      moveRows.map((m) => ({ ...m, gameId: retryId })),
    );
    return retryId;
  }
}

/** The name a deleted account's side gets in the games kept for its opponents (GitHub issue #17). */
export const DELETED_PLAYER_NAME = 'Deleted player';

/** The constraint that refuses a game whose player's account doesn't exist, per side. */
const PLAYER_ACCOUNT_CONSTRAINTS: Record<string, Color> = {
  games_white_user_id_users_id_fk: 'white',
  games_black_user_id_users_id_fk: 'black',
};

/** The side whose account is gone, if the save was refused for that reason. */
function findDeletedSide(error: unknown): Color | undefined {
  const pg = findPgError(error);
  if (pg?.code !== PG_FOREIGN_KEY_VIOLATION || !pg.constraint) return undefined;
  return PLAYER_ACCOUNT_CONSTRAINTS[pg.constraint];
}

/**
 * Saves the game; if a player's account was deleted meanwhile (GitHub issue #17), a game against
 * a person is saved without that account, as "Deleted player", so the opponent keeps it. A game
 * against the computer is not saved: a deleted account's computer games are deleted anyway.
 * Returns the id used, or null if it was not saved. Each side is tried at most once.
 */
async function insertFinishedGameSafely(
  repo: ReturnType<typeof getGamesRepository>,
  row: NewGameRow,
  moveRows: NewMoveRow[],
): Promise<string | null> {
  let current = row;
  for (;;) {
    try {
      return await insertFinishedGameOnce(repo, current, moveRows);
    } catch (error) {
      const side = findDeletedSide(error);
      const alreadyDetached = side === 'white' ? !current.whiteUserId : !current.blackUserId;
      if (!side || alreadyDetached) throw error;
      if (current.botColor) {
        recordsLogger.info("game not saved: the player's account was deleted", {
          gameId: row.id,
        });
        return null;
      }
      recordsLogger.info("saving game without a deleted player's account", {
        gameId: row.id,
        side,
      });
      current =
        side === 'white'
          ? { ...current, whiteUserId: null, whiteName: DELETED_PLAYER_NAME }
          : { ...current, blackUserId: null, blackName: DELETED_PLAYER_NAME };
    }
  }
}

/**
 * Save `game` (which has just finished), one attempt (#7). Resolves to whether it is in the
 * database now; never rejects. GameManager waits for it before the game leaves memory, and tells
 * the players (game_saved, #221).
 */
export function saveFinishedGame(game: Game): Promise<boolean> {
  const { white, black, result, startedAt, endedAt } = game;
  if (!white || !black || !result || !startedAt || !endedAt) return Promise.resolve(false);
  if (!hasOneRealPlayer(game)) {
    // Never computer against computer (#166): such a game is a bug and is not saved.
    recordsLogger.error('a game without one real player was not saved', { gameId: game.gameId });
    return Promise.resolve(false);
  }

  const { bot } = game;
  const row: NewGameRow = {
    id: game.gameId,
    // The bot's side is not an account (#60): no user id, its display name.
    whiteUserId: isBotPlayerId(white.playerId) ? null : white.playerId,
    whiteName: white.name,
    blackUserId: isBotPlayerId(black.playerId) ? null : black.playerId,
    blackName: black.name,
    winner: result.winner,
    endReason: result.reason,
    initialMs: game.timeControl.initialMs,
    incrementMs: game.timeControl.incrementMs,
    whiteMsLeft: game.clock.whiteMs, // the clock is stopped when a game finishes
    blackMsLeft: game.clock.blackMs,
    finalFen: game.fen,
    moveCount: game.moves.length,
    // rematch_of stays empty: there is no rematch since GitHub issue #177 (old games keep theirs).
    botColor: bot?.color ?? null,
    botLevel: bot?.strength.level ?? null,
    botElo: bot?.strength.elo ?? null,
    botMovetimeMs: bot?.strength.thinkMs ?? null,
    engineVersion: bot?.engine ?? null,
    botCharacterId: bot?.characterId ?? null, // the named opponent (#141)
    takebackCount: game.takebacks,
    hintsUsed: game.hintsUsed,
    hintPlies: [...game.hintPlies],
    assisted: isAssisted(game),
    visibility: game.visibility, // chosen at creation, never changed (#201, #202)
    createdAt: game.createdAt,
    startedAt,
    endedAt,
  };

  const moveRows: NewMoveRow[] = game.moves.map((move, i) => ({
    gameId: game.gameId,
    ply: i + 1,
    color: move.color,
    fromSquare: move.from,
    toSquare: move.to,
    promotion: move.promotion ?? null,
    san: move.san,
    clockMsLeft: move.clockMsLeft,
  }));

  const save = insertFinishedGameSafely(getGamesRepository(), row, moveRows)
    .then(
      (savedId) => {
        if (savedId === null) return false;
        recordsLogger.info('game saved', {
          gameId: savedId,
          reason: result.reason,
          moves: moveRows.length,
        });
        return true;
      },
      (error: unknown) => {
        recordsLogger.error('could not save finished game', { gameId: game.gameId, err: error });
        return false;
      },
    )
    .finally(() => savesInProgress.delete(save));
  savesInProgress.add(save);
  return save;
}

/** Resolves when no save is running (shutdown calls it). Includes saves started meanwhile. */
export async function waitForGameSaves(): Promise<void> {
  while (savesInProgress.size > 0) await Promise.all(savesInProgress);
}

// ── Reading: past games and the win/loss record ──────────────────────────────

/** Past games per page. */
export const PAST_GAMES_PAGE_SIZE = 20;

/**
 * One page of the account's past games, newest first, optionally only wins/losses/draws and
 * only against people or the computer (#62). Aborted and assisted games are listed too.
 */
export async function listPastGames(
  player: Player,
  options: { result: ResultFilter; opponent?: OpponentFilter; page: number },
): Promise<PastGamesPage> {
  const { result, opponent = 'all', page } = options;
  const { rows, total } = await getGamesRepository().listSavedGamesOf(player.playerId, {
    result,
    opponent,
    limit: PAST_GAMES_PAGE_SIZE,
    offset: (page - 1) * PAST_GAMES_PAGE_SIZE,
  });
  return {
    games: rows.map((row) => buildPastGameSummary(row, player.playerId)),
    page,
    pageSize: PAST_GAMES_PAGE_SIZE,
    total,
    totalPages: Math.ceil(total / PAST_GAMES_PAGE_SIZE),
  };
}

/**
 * One past game with its moves, for the replay. Only its players can see it:
 *   404 GAME_NOT_FOUND if there is no such saved game or the account didn't play in it
 */
export async function getPastGame(player: Player, gameId: string): Promise<PastGame> {
  const found = await getGamesRepository().findSavedGameOf(player.playerId, gameId);
  if (!found) throw new NotFoundError('Game not found', { code: 'GAME_NOT_FOUND' });

  const { game: row, moves } = found;
  const yourColor = getColorIn(row, player.playerId);
  return {
    gameId: row.id,
    white: { name: row.whiteName },
    black: { name: row.blackName },
    yourColor,
    result: { winner: row.winner, reason: row.endReason },
    outcome: getOutcomeFor(row, yourColor),
    timeControl: { initialMs: row.initialMs, incrementMs: row.incrementMs },
    finalClock: { whiteMs: row.whiteMsLeft, blackMs: row.blackMsLeft },
    finalFen: row.finalFen,
    movesPlayed: row.moveCount,
    moves: moves.map((m) => ({
      color: m.color,
      from: m.fromSquare,
      to: m.toSquare,
      ...(m.promotion && { promotion: m.promotion as PromotionPiece }),
      san: m.san,
      clockMsLeft: m.clockMsLeft,
    })),
    rematchOf: row.rematchOf,
    bot: getBotViewOf(row),
    takebacks: row.takebackCount,
    assisted: row.assisted,
    hintsUsed: row.hintsUsed,
    hintPlies: row.hintPlies,
    visibility: getVisibilityOf(row),
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
  };
}

/**
 * Wins, losses and draws over the account's saved games against people (the default) or the
 * computer (#62). Aborted and assisted games don't count.
 */
export async function getPlayerStats(
  player: Player,
  opponent: StatsOpponent = 'human',
): Promise<PlayerStats> {
  return getGamesRepository().getStatsOf(player.playerId, opponent);
}

const getColorIn = (row: GameRow, userId: string): Color =>
  row.whiteUserId === userId ? 'white' : 'black';

/** A saved game's visibility (the column is text, checked by the database: #202). */
export const getVisibilityOf = (row: Pick<GameRow, 'visibility'>): GameVisibility =>
  row.visibility === 'public' ? 'public' : 'private';

/** A saved bot game's bot, as browsers see it; null for a game between two people. */
export function getBotViewOf(row: GameRow): BotView | null {
  if (row.botColor === null) return null;
  return {
    color: row.botColor,
    name: row.botColor === 'white' ? row.whiteName : row.blackName,
    level: row.botLevel,
    elo: row.botElo,
    characterId: row.botCharacterId,
  };
}

export function getOutcomeFor(
  row: Pick<GameRow, 'winner' | 'endReason'>,
  yourColor: Color,
): Outcome {
  if (row.endReason === 'aborted') return 'aborted';
  if (row.winner === null) return 'draw';
  return row.winner === yourColor ? 'win' : 'loss';
}

/** A saved game as a "past games" line, from the account's side. */
function buildPastGameSummary(row: GameRow, userId: string): PastGameSummary {
  const yourColor = getColorIn(row, userId);
  return {
    gameId: row.id,
    yourColor,
    opponent: { name: yourColor === 'white' ? row.blackName : row.whiteName },
    result: { winner: row.winner, reason: row.endReason },
    outcome: getOutcomeFor(row, yourColor),
    movesPlayed: row.moveCount,
    bot: getBotViewOf(row),
    takebacks: row.takebackCount,
    assisted: row.assisted,
    hintsUsed: row.hintsUsed,
    visibility: getVisibilityOf(row),
    endedAt: row.endedAt,
  };
}
