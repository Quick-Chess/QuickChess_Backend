/**
 * The bot's move loop (GitHub issue #60): plays the computer's side of bot games.
 *
 * It listens to game updates. When an active bot game turns to the bot, it asks the engine for a
 * move (the strength's limits within the bot's clock budget, engine/strength.ts), waits so the
 * reply never shows sooner than MIN_REPLY_MS after the player's move, and plays it through
 * makeMove with BOT_PLAYER_ID: the same checks as any player's move. No other code path applies
 * an engine move.
 *
 * An answer is played only if the game is still the same game, still active, and its move token
 * (moves played + takebacks, game/bot.ts) still matches the one the search was asked for.
 * Otherwise it is dropped (an info log): the player resigned, the game ended on time, or a
 * takeback (#94) changed the position meanwhile.
 *
 * At most one search per game runs at a time. A search is aborted when its game ends, leaves
 * memory, or the position changes under it.
 *
 * Engine failures (crash, deadline, busy, unavailable, an illegal answer) are reported to the
 * listeners of onBotEngineFailure and logged. Retrying and aborting the game are #61's.
 */
import { setTimeout as sleep } from 'node:timers/promises';
import { env } from '../config/env.js';
import { getEngine } from '../engine/index.js';
import { humanPaceDelayMs, searchLimitsFor } from '../engine/strength.js';
import { EngineAbortedError, EngineError } from '../engine/types.js';
import { BOT_PLAYER_ID, botMoveToken, isBotTurn } from '../game/bot.js';
import { getRemainingMs } from '../game/clock.js';
import {
  STARTING_FEN,
  type Game,
  type MoveRequest,
  type PlayedMove,
  type PromotionPiece,
} from '../game/types.js';
import { AppError } from '../lib/errors/index.js';
import { logger as rootLogger } from '../lib/logger/index.js';
import { onGameRemoved, onGameUpdated } from './game-events.js';
import { findGame, makeMove } from './games.service.js';

const logger = rootLogger.child({ service: 'bot-player' });

/** A search under way for one game. */
interface PendingSearch {
  token: string;
  controller: AbortController;
}

const pending = new Map<string, PendingSearch>();

/** Why the bot could not play a move. */
export interface BotEngineFailure {
  gameId: string;
  /** The engine error's code (ENGINE_FAILED, ENGINE_BUSY, ENGINE_UNAVAILABLE…) or ILLEGAL_MOVE. */
  code: string;
  message: string;
}

type FailureListener = (game: Game, failure: BotEngineFailure) => void;
const failureListeners = new Set<FailureListener>();

/** Listen for engine failures in bot games (#61 retries, then aborts the game). */
export function onBotEngineFailure(listener: FailureListener): () => void {
  failureListeners.add(listener);
  return () => {
    failureListeners.delete(listener);
  };
}

/** At startup (server.ts): start playing bot games. Returns the function that stops it. */
export function startBotPlayer(): () => void {
  const stopUpdates = onGameUpdated(handleGameUpdated);
  const stopRemovals = onGameRemoved((gameId) => cancelSearch(gameId, 'game removed'));
  return () => {
    stopUpdates();
    stopRemovals();
    for (const gameId of [...pending.keys()]) cancelSearch(gameId, 'shutting down');
  };
}

/** Searches running now (tests, and the admin's live numbers later). */
export function getPendingBotSearches(): number {
  return pending.size;
}

function handleGameUpdated(game: Game): void {
  if (!game.bot) return;
  const current = pending.get(game.gameId);
  if (current && (game.status !== 'active' || current.token !== botMoveToken(game))) {
    cancelSearch(game.gameId, game.status === 'active' ? 'position changed' : 'game over');
  }
  if (isBotTurn(game) && !pending.has(game.gameId)) void playBotMove(game);
}

/** `reason` documents the call sites; cancellations are routine and not logged. */
function cancelSearch(gameId: string, reason: string): void {
  const search = pending.get(gameId);
  if (!search) return;
  pending.delete(gameId);
  search.controller.abort(); // routine (every game that ends mid-search): not logged
  void reason;
}

/** The game is still the one the search was for, active, at the same position, bot to move. */
function isStillCurrent(game: Game, token: string): boolean {
  return findGame(game.gameId) === game && isBotTurn(game) && botMoveToken(game) === token;
}

async function playBotMove(game: Game): Promise<void> {
  const bot = game.bot!;
  const { gameId } = game;
  const token = botMoveToken(game);
  const search: PendingSearch = { token, controller: new AbortController() };
  pending.set(gameId, search);
  const { signal } = search.controller;

  // The bot's turn began when the player's move started its clock (or now, for its first move).
  const now = Date.now();
  const turnStartedAt =
    game.clock.running === bot.color && game.clock.runningSince !== null
      ? game.clock.runningSince
      : now;

  try {
    const engine = getEngine();
    const limits = searchLimitsFor(
      bot.strength,
      {
        remainingMs: getRemainingMs(game.clock, bot.color, now),
        incrementMs: game.timeControl.incrementMs,
      },
      env.BOT_MAX_MOVETIME_MS,
    );
    const result = await engine.bestMove({
      // From the start with every move, so the engine knows the game's repetitions.
      fen: STARTING_FEN,
      moves: game.moves.map(toUci),
      ...limits,
      priority: 'move',
      gameId,
      signal,
    });
    bot.engine ??= engine.status().info?.name ?? null;

    const waitMs = humanPaceDelayMs(Date.now() - turnStartedAt);
    if (waitMs > 0) await sleep(waitMs, undefined, { signal, ref: false });

    if (pending.get(gameId) !== search) return; // cancelled meanwhile
    pending.delete(gameId);
    if (!isStillCurrent(game, token)) {
      logger.info('bot move dropped: the game moved on', { gameId, token });
      return;
    }
    playOrReport(game, result.uciMove);
  } catch (error) {
    const wasCurrent = pending.get(gameId) === search;
    if (wasCurrent) pending.delete(gameId);
    if (signal.aborted || error instanceof EngineAbortedError) return; // cancelled: nothing to do
    if (!wasCurrent || !isStillCurrent(game, token)) return; // the answer no longer matters
    const code = error instanceof EngineError ? error.code : 'ENGINE_FAILED';
    const message = error instanceof Error ? error.message : String(error);
    reportFailure(game, { gameId, code, message });
  }
}

/** Play the engine's move through makeMove; an illegal one is an engine failure. */
function playOrReport(game: Game, uciMove: string): void {
  try {
    makeMove(game.gameId, BOT_PLAYER_ID, toMoveRequest(uciMove));
  } catch (error) {
    if (error instanceof AppError && error.code === 'ILLEGAL_MOVE') {
      reportFailure(game, {
        gameId: game.gameId,
        code: 'ILLEGAL_MOVE',
        message: `the engine answered an illegal move: ${uciMove}`,
      });
      return;
    }
    // The game ended at the same moment (e.g. on time): nothing to play any more.
    logger.info('bot move not played', {
      gameId: game.gameId,
      code: error instanceof AppError ? error.code : undefined,
    });
  }
}

function reportFailure(game: Game, failure: BotEngineFailure): void {
  logger.error('bot engine failure', { ...failure });
  for (const listener of failureListeners) listener(game, failure);
}

/** A played move in UCI: e2e4, e7e8q. */
export function toUci(move: Pick<PlayedMove, 'from' | 'to' | 'promotion'>): string {
  return `${move.from}${move.to}${move.promotion ?? ''}`;
}

/** An engine's UCI move as a move request. */
export function toMoveRequest(uciMove: string): MoveRequest {
  const promotion = uciMove[4] as PromotionPiece | undefined;
  return {
    from: uciMove.slice(0, 2),
    to: uciMove.slice(2, 4),
    ...(promotion && { promotion }),
  };
}

/** Forget every search. For tests only. */
export function clearBotSearches(): void {
  for (const gameId of [...pending.keys()]) cancelSearch(gameId, 'test reset');
}
