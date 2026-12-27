/**
 * The bot's move loop (GitHub issues #60, #61): plays the computer's side of bot games.
 *
 * It listens to game updates. When an active bot game turns to the bot, it asks the engine for a
 * move (the strength's limits within the bot's clock budget, engine/strength.ts), waits so the
 * reply never shows sooner than MIN_REPLY_MS after the player's move, and plays it through
 * gameManager.makeMove with BOT_PLAYER_ID: the same checks as any player's move. No other code path applies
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
 * The bot's clock (#61): it runs from the player's move until the bot's move is played, so the
 * queue wait, the search and the pace wait all count. In time trouble the pace wait shrinks (it
 * never takes more than time left / 30). If the bot runs out of time anyway (an overloaded
 * server), the player wins on time: a warn log says how long the search and the queue took.
 *
 * Engine failures (#61): a crash, a deadline overrun, a busy queue, an unavailable engine or an
 * illegal answer is retried once (the pool replaces a crashed or stuck process; the bot's clock
 * keeps running). A second failure on the same move ends the game 'aborted'
 * (gameManager.abortBotGame): no winner, not counted. Each failure is logged and reported
 * to the listeners of onBotEngineFailure.
 *
 * No draw offers in bot games (GitHub issue #185): the game manager refuses them, so the bot
 * never answers one. It never offers a draw and never resigns; automatic draws still apply.
 *
 * Characters (#141): a character with a style and a tolerance (levels 1–6) asks for
 * STYLE_MULTI_PV lines and plays the one its style picks among those close to the engine's own
 * choice (engine/style.ts), seeded by the game and position, so the same position in the same
 * game gives the same move. Levels 7–8, the custom strength and games without a character play
 * the engine's choice.
 */
import { env } from '../config/env.js';
import { findCharacter, type BotCharacter } from '../engine/characters.js';
import { getEngine } from '../engine/index.js';
import { chooseStyledMove, hashSeed, STYLE_MULTI_PV } from '../engine/style.js';
import { humanPaceDelayMs, searchLimitsFor } from '../engine/strength.js';
import { EngineAbortedError, EngineError, type SearchResult } from '../engine/types.js';
import { BOT_PLAYER_ID, botMoveToken, isBotTurn } from '../game/bot.js';
import { describeUciMoves } from '../game/chess-rules.js';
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
import { recordBotMove, SLOW_QUEUE_WAIT_MS } from './bot-monitoring.js';
import { onGameRemoved, onGameUpdated } from './game-events.js';
import { gameManager } from './game-manager.js';

const logger = rootLogger.child({ service: 'bot-player' });

/** A search under way for one game. */
interface PendingSearch {
  token: string;
  controller: AbortController;
  startedAt: number;
}

const pending = new Map<string, PendingSearch>();
/** Per game: the move token of the last engine failure (a second one on it aborts the game). */
const failedAt = new Map<string, string>();
/** Per game: the last search's queue wait and think time (the out-of-time log). */
const lastSearch = new Map<string, { waitedMs: number; searchMs: number }>();
/** Active bot games this loop has seen: their end is handled once. */
const activeGames = new Set<string>();

/** Why the bot could not play a move. */
export interface BotEngineFailure {
  gameId: string;
  /** The engine error's code (ENGINE_FAILED, ENGINE_BUSY, ENGINE_UNAVAILABLE…) or ILLEGAL_MOVE. */
  code: string;
  message: string;
}

type FailureListener = (game: Game, failure: BotEngineFailure) => void;
const failureListeners = new Set<FailureListener>();

/** Listen for engine failures in bot games (monitoring, tests). */
export function onBotEngineFailure(listener: FailureListener): () => void {
  failureListeners.add(listener);
  return () => {
    failureListeners.delete(listener);
  };
}

/** At startup (server.ts): start playing bot games. Returns the function that stops it. */
export function startBotPlayer(): () => void {
  const stopUpdates = onGameUpdated(handleGameUpdated);
  const stopRemovals = onGameRemoved(forgetGame);
  return () => {
    stopUpdates();
    stopRemovals();
    clearBotSearches();
  };
}

/** Searches running now (tests, and the admin's live numbers later). */
export function getPendingBotSearches(): number {
  return pending.size;
}

function handleGameUpdated(game: Game): void {
  if (!game.bot) return;
  const { gameId } = game;
  if (game.status === 'active') activeGames.add(gameId);
  else if (activeGames.delete(gameId)) handleGameEnded(game);

  const current = pending.get(gameId);
  if (current && (game.status !== 'active' || current.token !== botMoveToken(game))) {
    cancelSearch(gameId);
  }
  if (isBotTurn(game) && !pending.has(gameId)) void playBotMove(game);
}

/** Once, when an active bot game ends: the out-of-time log, and the failure count is forgotten. */
function handleGameEnded(game: Game): void {
  const bot = game.bot!;
  failedAt.delete(game.gameId);
  const botMsLeft = bot.color === 'white' ? game.clock.whiteMs : game.clock.blackMs;
  if (game.result?.reason !== 'timeout' || botMsLeft > 0) return;
  const search = pending.get(game.gameId);
  logger.warn('bot ran out of time', {
    gameId: game.gameId,
    moves: game.moves.length,
    // A search still running when the clock hit zero, and the last answered one.
    searchRunningMs: search ? Date.now() - search.startedAt : null,
    lastQueueWaitMs: lastSearch.get(game.gameId)?.waitedMs ?? null,
    lastSearchMs: lastSearch.get(game.gameId)?.searchMs ?? null,
  });
}

/** The game left memory (or the loop stops): drop everything kept for it. */
function forgetGame(gameId: string): void {
  cancelSearch(gameId);
  failedAt.delete(gameId);
  lastSearch.delete(gameId);
  activeGames.delete(gameId);
}

/** Routine (every game that ends mid-search, every takeback): not logged. */
function cancelSearch(gameId: string): void {
  const search = pending.get(gameId);
  if (!search) return;
  pending.delete(gameId);
  search.controller.abort();
}

/** The game is still the one the search was for, active, at the same position, bot to move. */
function isStillCurrent(game: Game, token: string): boolean {
  return (
    gameManager.findGame(game.gameId) === game && isBotTurn(game) && botMoveToken(game) === token
  );
}

/** A wait that jest's fake timers control, and that an abort ends early. */
function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(new EngineAbortedError());
    const onAbort = () => {
      clearTimeout(timer);
      reject(new EngineAbortedError());
    };
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    timer.unref();
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

async function playBotMove(game: Game): Promise<void> {
  const bot = game.bot!;
  const { gameId } = game;
  const token = botMoveToken(game);
  const now = Date.now();
  const search: PendingSearch = { token, controller: new AbortController(), startedAt: now };
  pending.set(gameId, search);
  const { signal } = search.controller;

  // The bot's turn began when the player's move started its clock (or now, for its first move).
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
    const moves = game.moves.map(toUci);
    const styled = styledCharacterOf(bot.characterId);
    const result = await engine.bestMove({
      // From the start with every move, so the engine knows the game's repetitions.
      fen: STARTING_FEN,
      moves,
      ...limits,
      ...(styled && { multiPv: STYLE_MULTI_PV }),
      priority: 'move',
      gameId,
      signal,
    });
    bot.engine ??= engine.status().info?.name ?? null;
    lastSearch.set(gameId, { waitedMs: result.waitedMs, searchMs: result.searchMs });
    logSearch(game, result, engine.status().queued);

    // The human pace, but never more than time left / 30: in time trouble the bot just moves.
    const answeredAt = Date.now();
    const waitMs = Math.min(
      humanPaceDelayMs(answeredAt - turnStartedAt),
      getRemainingMs(game.clock, bot.color, answeredAt) / 30,
    );
    if (waitMs > 0) await delay(waitMs, signal);

    if (pending.get(gameId) !== search) return; // cancelled meanwhile
    pending.delete(gameId);
    if (!isStillCurrent(game, token)) {
      logger.info('bot move dropped: the game moved on', { gameId, token });
      return;
    }
    const uciMove = styled
      ? chooseStyledMove({
          anchor: result.uciMove,
          lines: result.lines,
          style: styled.style,
          toleranceCp: styled.toleranceCp,
          describe: (candidates) => describeUciMoves(STARTING_FEN, moves, candidates),
          seed: hashSeed(`${gameId}:${token}`),
        })
      : result.uciMove;
    playOrReport(game, uciMove);
  } catch (error) {
    const wasCurrent = pending.get(gameId) === search;
    if (wasCurrent) pending.delete(gameId);
    if (signal.aborted || error instanceof EngineAbortedError) return; // cancelled: nothing to do
    if (!wasCurrent || !isStillCurrent(game, token)) return; // the answer no longer matters
    const code = error instanceof EngineError ? error.code : 'ENGINE_FAILED';
    const message = error instanceof Error ? error.message : String(error);
    handleFailure(game, { gameId, code, message });
  }
}

/**
 * One line per bot move searched (#95): its strength, the queue wait, the search time, depth and
 * nodes. Never the position or the moves (not needed, and they make logs large). A wait over
 * SLOW_QUEUE_WAIT_MS is also a warning: the engines are too few for the games being played.
 */
function logSearch(game: Game, result: SearchResult, queued: number): void {
  const bot = game.bot!;
  const best = result.lines[0];
  logger.info('bot move searched', {
    gameId: game.gameId,
    botLevel: bot.strength.level,
    elo: bot.strength.elo,
    characterId: bot.characterId,
    queueWaitMs: result.waitedMs,
    searchMs: result.searchMs,
    depth: best?.depth ?? null,
    nodes: best?.nodes ?? null,
  });
  if (result.waitedMs > SLOW_QUEUE_WAIT_MS) {
    logger.warn('bot move waited long for an engine', {
      gameId: game.gameId,
      queueWaitMs: result.waitedMs,
      queued,
    });
  }
  recordBotMove(result);
}

/** The game's character, if it plays with a style (a style other than balanced, some tolerance). */
function styledCharacterOf(characterId: string | null): BotCharacter | undefined {
  const character = findCharacter(characterId);
  return character && character.style !== 'balanced' && character.toleranceCp > 0
    ? character
    : undefined;
}

/** Play the engine's move through gameManager.makeMove; an illegal one is an engine failure. */
function playOrReport(game: Game, uciMove: string): void {
  try {
    gameManager.makeMove(game.gameId, BOT_PLAYER_ID, toMoveRequest(uciMove));
    failedAt.delete(game.gameId);
  } catch (error) {
    if (error instanceof AppError && error.code === 'ILLEGAL_MOVE') {
      handleFailure(game, {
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

/** First failure on a move: search again. Second on the same move: the game is aborted. */
function handleFailure(game: Game, failure: BotEngineFailure): void {
  for (const listener of failureListeners) listener(game, failure);
  const token = botMoveToken(game);
  if (failedAt.get(game.gameId) === token) {
    failedAt.delete(game.gameId);
    logger.error('bot engine failed again: game aborted', { ...failure, token });
    gameManager.abortBotGame(game.gameId, 'engine_failure');
    return;
  }
  failedAt.set(game.gameId, token);
  logger.warn('bot engine failure: retrying', { ...failure, token });
  if (isStillCurrent(game, token) && !pending.has(game.gameId)) void playBotMove(game);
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

/** Forget every search and per-game record. For tests and shutdown. */
export function clearBotSearches(): void {
  const gameIds = new Set([
    ...pending.keys(),
    ...failedAt.keys(),
    ...lastSearch.keys(),
    ...activeGames,
  ]);
  for (const gameId of gameIds) forgetGame(gameId);
}
