/**
 * Hints in bot games (GitHub issue #142): on the player's turn, the server engine's best move for
 * them. HINTS_PER_GAME (3) per game; using any marks the game Assisted, so it is saved and
 * replayable but not counted in records or stats (the takeback rule, #94).
 *
 *   requestHint(gameId, playerId) → { from, to, promotion?, hintsLeft }
 *
 * - **The search:** full strength (no Skill Level or Elo limit), BOT_HINT_MOVETIME_MS, on the
 *   shared engine pool with priority 'hint': every bot move waiting in the queue goes first.
 * - **One at a time per game:** game.bot.hintSearch, on the game (#234); a second request while
 *   one is searching → HINT_NOT_AVAILABLE.
 * - **The clock keeps running:** the hint is the player's own thinking time.
 * - **Stale answers are dropped:** the hint is for the move token (moves played + takebacks,
 *   game/bot.ts) it was asked at. If the player moves or takes back meanwhile, or the game ends,
 *   the search is aborted and the hint is not counted.
 * - **Failures don't use a hint:** a full queue, a crash or an unavailable engine answer
 *   HINT_NOT_AVAILABLE (`details.retryable`); only a hint that is shown counts (gameManager.recordHint).
 *
 * Errors (AppError, sent to that player's connection by the WebSocket layer):
 *   409 NOT_A_BOT_GAME, 409 GAME_OVER / GAME_NOT_ACTIVE (as any action)
 *   409 HINT_LIMIT_REACHED   all hints used
 *   409 HINT_NOT_AVAILABLE   not your move; one already searching; the position changed;
 *                            the engine failed or was busy (retryable)
 */
import { env } from '../config/env.js';
import { getEngine } from '../engine/index.js';
import { EngineAbortedError, EngineError } from '../engine/types.js';
import { botMoveToken } from '../game/bot.js';
import { HINTS_PER_GAME } from '../game/clock.js';
import {
  STARTING_FEN,
  type Color,
  type EngineSearch,
  type Game,
  type PromotionPiece,
} from '../game/types.js';
import { ConflictError } from '../lib/errors/index.js';
import { logger as rootLogger } from '../lib/logger/index.js';
import { toMoveRequest, toUci } from './bot-player.service.js';
import { onGameUpdated } from './game-events.js';
import { gameManager } from './game-manager.js';

const logger = rootLogger.child({ service: 'bot-hints' });

/** A hint as the player receives it. */
export interface HintAnswer {
  from: string;
  to: string;
  promotion?: PromotionPiece;
  hintsLeft: number;
}

/** Started with the bot loop (startBotPlayer): stale searches are aborted as soon as the game moves on. */
export function startBotHints(): () => void {
  const stopUpdates = onGameUpdated(handleGameUpdated);
  return () => {
    stopUpdates();
    clearBotHints();
  };
}

function handleGameUpdated(game: Game): void {
  const hint = game.bot?.hintSearch;
  if (hint && (game.status !== 'active' || botMoveToken(game) !== hint.token)) cancelHint(game);
}

function cancelHint(game: Game): void {
  const hint = game.bot?.hintSearch;
  if (!hint) return;
  game.bot!.hintSearch = undefined;
  hint.controller.abort();
}

/** The game is still the one the hint was asked in, active, at the same position, the player's move. */
function isStillCurrent(game: Game, token: string, color: Color): boolean {
  return (
    gameManager.findGame(game.gameId) === game &&
    game.status === 'active' &&
    game.turn === color &&
    botMoveToken(game) === token
  );
}

const notAvailable = (message: string, retryable: boolean) =>
  new ConflictError(message, { code: 'HINT_NOT_AVAILABLE', details: { retryable } });

/** Search the player's best move now; counts as one of their hints once it is returned. */
export async function requestHint(gameId: string, playerId: string): Promise<HintAnswer> {
  const { game, color } = gameManager.verifyHintAllowed(gameId, playerId);
  const bot = game.bot!;
  if (bot.hintSearch) {
    throw notAvailable('A hint is already being worked out', true);
  }

  const token = botMoveToken(game);
  const hint: EngineSearch = { token, controller: new AbortController() };
  bot.hintSearch = hint;

  try {
    const result = await getEngine().bestMove({
      // From the start with every move, so the engine knows the game's repetitions.
      fen: STARTING_FEN,
      moves: game.moves.map(toUci),
      movetimeMs: env.BOT_HINT_MOVETIME_MS,
      priority: 'hint',
      gameId,
      signal: hint.controller.signal,
    });
    if (bot.hintSearch !== hint || !isStillCurrent(game, token, color)) {
      throw new EngineAbortedError();
    }
    bot.hintSearch = undefined;

    gameManager.recordHint(game);
    const hintsLeft = Math.max(0, HINTS_PER_GAME - game.hintsUsed);
    logger.info('hint served', {
      gameId,
      ply: game.moves.length,
      hintsUsed: game.hintsUsed,
      searchMs: result.searchMs,
      waitedMs: result.waitedMs,
    });
    return { ...toMoveRequest(result.uciMove), hintsLeft };
  } catch (error) {
    if (bot.hintSearch === hint) bot.hintSearch = undefined;
    if (error instanceof EngineAbortedError || hint.controller.signal.aborted) {
      logger.info('hint dropped: the game moved on', { gameId, token });
      throw notAvailable('The position changed before the hint was ready', true);
    }
    const code = error instanceof EngineError ? error.code : 'ENGINE_FAILED';
    logger.warn('hint failed', {
      gameId,
      code,
      message: error instanceof Error ? error.message : String(error),
    });
    // The pool replaces a crashed process and a full queue empties: asking again can work.
    // An unavailable engine (switched off, or crash-looping) won't answer for a while.
    throw notAvailable(
      code === 'ENGINE_UNAVAILABLE'
        ? 'Hints are not available right now'
        : 'The computer is busy: try the hint again',
      code !== 'ENGINE_UNAVAILABLE',
    );
  }
}

/** Hint searches running now (tests, monitoring). */
export function getPendingHints(): number {
  return gameManager.listBotGames().filter((game) => game.bot!.hintSearch).length;
}

/** Abort every hint search. For tests and shutdown. */
export function clearBotHints(): void {
  for (const game of gameManager.listBotGames()) cancelHint(game);
}
