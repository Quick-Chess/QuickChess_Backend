/**
 * Saving finished games to the database: the game row + every move (with the clock after
 * each move).
 *
 * Called once, when a game finishes. The game stays in memory for the rematch window, so
 * saving runs in the background: the players never wait for the database, and a failed save
 * is logged and does not affect the game. Shutdown waits for saves still running.
 *
 * Also the reading side: an account's past games (the list and one game for the replay) and
 * its win/loss record.
 */
import type { GameRow, NewGameRow, NewMoveRow } from '../db/schema/index.js';
import type {
  Color,
  Game,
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
import { getGamesRepository, type ResultFilter } from '../repositories/games.repository.js';

const recordsLogger = logger.child({ service: 'game-records' });

// Saves still running, so shutdown can wait for them before closing the database.
const savesInProgress = new Set<Promise<void>>();

/** Save `game` (which has just finished). Never throws. */
export function saveFinishedGame(game: Game): void {
  const { white, black, result, startedAt, endedAt } = game;
  if (!white || !black || !result || !startedAt || !endedAt) return; // not a finished game

  const row: NewGameRow = {
    id: game.gameId,
    whiteUserId: white.playerId,
    whiteName: white.name,
    blackUserId: black.playerId,
    blackName: black.name,
    winner: result.winner,
    endReason: result.reason,
    initialMs: game.timeControl.initialMs,
    incrementMs: game.timeControl.incrementMs,
    whiteMsLeft: game.clock.whiteMs, // the clock is stopped when a game finishes
    blackMsLeft: game.clock.blackMs,
    finalFen: game.fen,
    moveCount: game.moves.length,
    rematchOf: game.rematchOf,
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

  const save = getGamesRepository()
    .insertFinishedGame(row, moveRows)
    .then(
      () =>
        recordsLogger.info('game saved', {
          gameId: game.gameId,
          reason: result.reason,
          moves: moveRows.length,
        }),
      (error: unknown) =>
        recordsLogger.error('could not save finished game', { gameId: game.gameId, err: error }),
    )
    .finally(() => savesInProgress.delete(save));
  savesInProgress.add(save);
}

/** Resolves when no save is running (shutdown calls it). Includes saves started meanwhile. */
export async function waitForGameSaves(): Promise<void> {
  while (savesInProgress.size > 0) await Promise.all(savesInProgress);
}

// ── Reading: past games and the win/loss record ──────────────────────────────

/** Past games per page. */
export const PAST_GAMES_PAGE_SIZE = 20;

/** One page of the account's past games, newest first, optionally only wins/losses/draws. */
export async function listPastGames(
  player: Player,
  options: { result: ResultFilter; page: number },
): Promise<PastGamesPage> {
  const { result, page } = options;
  const { rows, total } = await getGamesRepository().listSavedGamesOf(player.playerId, {
    result,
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
    outcome: getOutcomeFor(row.winner, yourColor),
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
    createdAt: row.createdAt,
    startedAt: row.startedAt,
    endedAt: row.endedAt,
  };
}

/** Wins, losses and draws over the account's saved games. */
export async function getPlayerStats(player: Player): Promise<PlayerStats> {
  return getGamesRepository().getStatsOf(player.playerId);
}

const getColorIn = (row: GameRow, userId: string): Color =>
  row.whiteUserId === userId ? 'white' : 'black';

function getOutcomeFor(winner: Color | null, yourColor: Color): Outcome {
  if (winner === null) return 'draw';
  return winner === yourColor ? 'win' : 'loss';
}

/** A saved game as a "past games" line, from the account's side. */
function buildPastGameSummary(row: GameRow, userId: string): PastGameSummary {
  const yourColor = getColorIn(row, userId);
  return {
    gameId: row.id,
    yourColor,
    opponent: { name: yourColor === 'white' ? row.blackName : row.whiteName },
    result: { winner: row.winner, reason: row.endReason },
    outcome: getOutcomeFor(row.winner, yourColor),
    movesPlayed: row.moveCount,
    endedAt: row.endedAt,
  };
}
