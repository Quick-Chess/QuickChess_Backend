/**
 * Saving finished games to the database (the user's rules, see DECISIONS.md step 15):
 *
 *   account vs account → the game row + every move (with the clock after each move)
 *   account vs guest   → the game row only (for the account's win/loss record)
 *   guest vs guest     → nothing
 *
 * Called once, when a game finishes. The game stays in memory for the rematch window, so
 * saving runs in the background: the players never wait for the database, and a failed save
 * is logged and does not affect the game.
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
import { ForbiddenError, NotFoundError } from '../lib/errors/index.js';
import { logger } from '../lib/logger/index.js';
import {
  findSavedGameOf,
  listSavedGamesOf,
  statsOf,
  insertFinishedGame,
  type ResultFilter,
} from '../repositories/games.repository.js';

const recordsLogger = logger.child({ module: 'game-records' });

const isAccount = (player: Player) => player.kind === 'user';

/** Save `game` (which has just finished) by the rules above. Never throws. */
export function saveFinishedGame(game: Game): void {
  const { white, black, result, startedAt, endedAt } = game;
  if (!white || !black || !result || !startedAt || !endedAt) return; // not a finished game

  const accounts = Number(isAccount(white)) + Number(isAccount(black));
  if (accounts === 0) return;

  const row: NewGameRow = {
    id: game.gameId,
    whiteUserId: isAccount(white) ? white.playerId : null,
    whiteName: white.name,
    whiteKind: white.kind,
    blackUserId: isAccount(black) ? black.playerId : null,
    blackName: black.name,
    blackKind: black.kind,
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

  const moveRows: NewMoveRow[] =
    accounts === 2
      ? game.moves.map((move, i) => ({
          gameId: game.gameId,
          ply: i + 1,
          color: move.color,
          fromSquare: move.from,
          toSquare: move.to,
          promotion: move.promotion ?? null,
          san: move.san,
          clockMsLeft: move.clockMsLeft,
        }))
      : [];

  insertFinishedGame(row, moveRows).then(
    () =>
      recordsLogger.info('game saved', {
        gameId: game.gameId,
        reason: result.reason,
        moves: moveRows.length,
      }),
    (error: unknown) =>
      recordsLogger.error('could not save finished game', { gameId: game.gameId, err: error }),
  );
}

// ── Reading: past games and the win/loss record ──────────────────────────────
// Only accounts have saved games (guest-vs-guest games aren't saved, and a guest's id is new
// after every restart): a guest gets 403 ACCOUNT_REQUIRED.

/** Past games per page. */
export const PAST_GAMES_PAGE_SIZE = 20;

/** One page of the account's past games, newest first, optionally only wins/losses/draws. */
export async function listPastGames(
  player: Player,
  options: { result: ResultFilter; page: number },
): Promise<PastGamesPage> {
  requireAccount(player);
  const { result, page } = options;
  const { rows, total } = await listSavedGamesOf(player.playerId, {
    result,
    limit: PAST_GAMES_PAGE_SIZE,
    offset: (page - 1) * PAST_GAMES_PAGE_SIZE,
  });
  return {
    games: rows.map((row) => pastGameSummary(row, player.playerId)),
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
  requireAccount(player);
  const found = await findSavedGameOf(player.playerId, gameId);
  if (!found) throw new NotFoundError('Game not found', { code: 'GAME_NOT_FOUND' });

  const { game: row, moves } = found;
  const yourColor = colorIn(row, player.playerId);
  return {
    gameId: row.id,
    white: { name: row.whiteName, kind: row.whiteKind },
    black: { name: row.blackName, kind: row.blackKind },
    yourColor,
    result: { winner: row.winner, reason: row.endReason },
    outcome: outcomeFor(row.winner, yourColor),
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
  requireAccount(player);
  return statsOf(player.playerId);
}

function requireAccount(player: Player): void {
  if (player.kind !== 'user') {
    throw new ForbiddenError('Only accounts have saved games', { code: 'ACCOUNT_REQUIRED' });
  }
}

const colorIn = (row: GameRow, userId: string): Color =>
  row.whiteUserId === userId ? 'white' : 'black';

function outcomeFor(winner: Color | null, yourColor: Color): Outcome {
  if (winner === null) return 'draw';
  return winner === yourColor ? 'win' : 'loss';
}

/** A saved game as a "past games" line, from the account's side. */
function pastGameSummary(row: GameRow, userId: string): PastGameSummary {
  const yourColor = colorIn(row, userId);
  return {
    gameId: row.id,
    yourColor,
    opponent:
      yourColor === 'white'
        ? { name: row.blackName, kind: row.blackKind }
        : { name: row.whiteName, kind: row.whiteKind },
    result: { winner: row.winner, reason: row.endReason },
    outcome: outcomeFor(row.winner, yourColor),
    movesPlayed: row.moveCount,
    hasMoves: row.whiteKind === 'user' && row.blackKind === 'user' && row.moveCount > 0,
    endedAt: row.endedAt,
  };
}
