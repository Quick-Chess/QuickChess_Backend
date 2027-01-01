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
 * At most one search per game runs at a time: game.bot.moveSearch, kept on the game so it goes
 * with it (#234). A search is aborted when its game ends or the position changes under it.
 *
 * The bot's clock (#61): it runs from the player's move until the bot's move is played, so the
 * queue wait, the search and the pace wait all count. In time trouble the pace wait shrinks (it
 * never takes more than time left / 30). If the bot runs out of time anyway (an overloaded
 * server), the player wins on time: a warn log says whether a search was still running.
 *
 * Engine failures (#61): a crash, a deadline overrun, a busy queue, an unavailable engine or an
 * illegal answer is retried once (the pool replaces a crashed or stuck process; the bot's clock
 * keeps running). A second failure on the same move ends the game 'aborted'
 * (gameManager.abortBotGame): no winner, not counted. Each failure is logged.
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
import { chooseBotMove, hashSeed, isStyled, STYLE_MULTI_PV } from '../engine/style.js';
import { humanPaceDelayMs, searchLimitsFor } from '../engine/strength.js';
import { EngineAbortedError, EngineError, type SearchResult } from '../engine/types.js';
import { BOT_PLAYER_ID, botMoveToken, isBotTurn } from '../game/bot.js';
import { describeUciMoves, legalUciMoves } from '../game/chess-rules.js';
import { getRemainingMs } from '../game/clock.js';
import {
  STARTING_FEN,
  type EngineSearch,
  type Game,
  type MoveRequest,
  type PlayedMove,
  type PromotionPiece,
} from '../game/types.js';
import { AppError } from '../lib/errors/index.js';
import { logger as rootLogger } from '../lib/logger/index.js';
import { SLOW_QUEUE_WAIT_MS } from './bot-monitoring.js';
import { onGameUpdated } from './game-events.js';
import { gameManager } from './game-manager.js';

const logger = rootLogger.child({ service: 'bot-player' });

/** Why the bot could not play a move. */
interface BotEngineFailure {
  gameId: string;
  /** The engine error's code (ENGINE_FAILED, ENGINE_BUSY, ENGINE_UNAVAILABLE…) or ILLEGAL_MOVE. */
  code: string;
  message: string;
}

/** At startup (server.ts): start playing bot games. Returns the function that stops it. */
export function startBotPlayer(): () => void {
  const stopUpdates = onGameUpdated(handleGameUpdated);
  return () => {
    stopUpdates();
    clearBotSearches();
  };
}

/** Searches running now (tests, and the admin's live numbers). */
export function getPendingBotSearches(): number {
  return gameManager.listBotGames().filter((game) => game.bot!.moveSearch).length;
}

function handleGameUpdated(game: Game): void {
  const { bot } = game;
  if (!bot) return;
  // A finished game's state is announced once (#221), so its end is handled once.
  if (game.status === 'finished') handleGameEnded(game);

  const current = bot.moveSearch;
  if (current && (game.status !== 'active' || current.token !== botMoveToken(game))) {
    cancelSearch(game);
  }
  if (isBotTurn(game) && !bot.moveSearch) void playBotMove(game);
}

/** When a bot game ends, before its search is cancelled: the out-of-time log. */
function handleGameEnded(game: Game): void {
  const bot = game.bot!;
  const botMsLeft = bot.color === 'white' ? game.clock.whiteMs : game.clock.blackMs;
  if (game.result?.reason !== 'timeout' || botMsLeft > 0) return;
  logger.warn('bot ran out of time', {
    gameId: game.gameId,
    moves: game.moves.length,
    // The engine was still thinking when the clock hit zero (the queue or the search too slow).
    searchRunning: bot.moveSearch !== undefined,
  });
}

/** Routine (every game that ends mid-search, every takeback): not logged. */
function cancelSearch(game: Game): void {
  const search = game.bot?.moveSearch;
  if (!search) return;
  game.bot!.moveSearch = undefined;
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
  const search: EngineSearch = { token, controller: new AbortController() };
  bot.moveSearch = search;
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
    logSearch(game, result, engine.status().queued);

    // The human pace, but never more than time left / 30: in time trouble the bot just moves.
    const answeredAt = Date.now();
    const waitMs = Math.min(
      humanPaceDelayMs(answeredAt - turnStartedAt),
      getRemainingMs(game.clock, bot.color, answeredAt) / 30,
    );
    if (waitMs > 0) await delay(waitMs, signal);

    if (bot.moveSearch !== search) return; // cancelled meanwhile
    bot.moveSearch = undefined;
    if (!isStillCurrent(game, token)) {
      logger.info('bot move dropped: the game moved on', { gameId, token });
      return;
    }
    const uciMove = chooseBotMove({
      anchor: result.uciMove,
      lines: result.lines,
      styled,
      // A scripted engine's moves are played as given (the tests' lines).
      mistakeChance: engine.scripted ? undefined : bot.strength.mistakeChance,
      describe: (candidates) => describeUciMoves(STARTING_FEN, moves, candidates),
      legalMoves: () => legalUciMoves(STARTING_FEN, moves),
      seed: hashSeed(`${gameId}:${token}`),
    });
    playOrReport(game, uciMove);
  } catch (error) {
    const wasCurrent = bot.moveSearch === search;
    if (wasCurrent) bot.moveSearch = undefined;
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
}

/** The game's character, if it plays with a style (a style other than balanced, some tolerance). */
function styledCharacterOf(characterId: string | null): BotCharacter | undefined {
  const character = findCharacter(characterId);
  return character && isStyled(character) ? character : undefined;
}

/** Play the engine's move through gameManager.makeMove; an illegal one is an engine failure. */
function playOrReport(game: Game, uciMove: string): void {
  try {
    gameManager.makeMove(game.gameId, BOT_PLAYER_ID, toMoveRequest(uciMove));
    game.bot!.failedMoveToken = undefined;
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
  const bot = game.bot!;
  const token = botMoveToken(game);
  if (bot.failedMoveToken === token) {
    bot.failedMoveToken = undefined;
    logger.error('bot engine failed again: game aborted', { ...failure, token });
    gameManager.abortBotGame(game.gameId, 'engine_failure');
    return;
  }
  bot.failedMoveToken = token;
  logger.warn('bot engine failure: retrying', { ...failure, token });
  if (isStillCurrent(game, token) && !bot.moveSearch) void playBotMove(game);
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

/** Abort every move search. For tests and shutdown. */
export function clearBotSearches(): void {
  for (const game of gameManager.listBotGames()) cancelSearch(game);
}
