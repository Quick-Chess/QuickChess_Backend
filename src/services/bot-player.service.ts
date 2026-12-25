/**
 * The bot's move loop (GitHub issues #60, #61): plays the computer's side of bot games.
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
 * The bot's clock (#61): it runs from the player's move until the bot's move is played, so the
 * queue wait, the search and the pace wait all count. In time trouble the pace wait shrinks (it
 * never takes more than time left / 30). If the bot runs out of time anyway (an overloaded
 * server), the player wins on time: a warn log says how long the search and the queue took.
 *
 * Engine failures (#61): a crash, a deadline overrun, a busy queue, an unavailable engine or an
 * illegal answer is retried once (the pool replaces a crashed or stuck process; the bot's clock
 * keeps running). A second failure on the same move ends the game 'aborted'
 * (games.service.ts, abortBotGame): no winner, not counted. Each failure is logged and reported
 * to the listeners of onBotEngineFailure.
 *
 * Draw offers (#61): the bot answers through acceptDraw / declineDraw, by game/bot-draw.ts's
 * rules: an evaluation of about 300 ms, a decline at once for a repeat offer or too much
 * material. Its move waits for that answer, so an offer is never "declined" by the bot moving.
 * The bot never offers a draw and never resigns.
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
import { EngineAbortedError, EngineError } from '../engine/types.js';
import { BOT_PLAYER_ID, botMoveToken, isBotTurn } from '../game/bot.js';
import {
  DRAW_EVAL_MS,
  botAcceptsDraw,
  isDrawableMaterial,
  isRepeatOffer,
} from '../game/bot-draw.js';
import { describeUciMoves } from '../game/chess-rules.js';
import { getOppositeColor, getRemainingMs } from '../game/clock.js';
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
import { abortBotGame, acceptDraw, declineDraw, findGame, makeMove } from './games.service.js';

const logger = rootLogger.child({ service: 'bot-player' });

/** A search under way for one game. */
interface PendingSearch {
  token: string;
  controller: AbortController;
  startedAt: number;
}

/** A draw answer under way for one game. */
interface PendingDrawAnswer {
  token: string;
  controller: AbortController;
  /** Settles when the answer is given or dropped (the bot's move waits for it). */
  done: Promise<void>;
}

const pending = new Map<string, PendingSearch>();
const drawAnswers = new Map<string, PendingDrawAnswer>();
/** Per game: the move token of the last engine failure (a second one on it aborts the game). */
const failedAt = new Map<string, string>();
/** Per game: the ply at which the bot last declined a draw (repeat offers). */
const drawDeclinedAtPly = new Map<string, number>();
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
  const answer = drawAnswers.get(gameId);
  if (answer && !isDrawStillOffered(game, answer.token)) cancelDrawAnswer(gameId);

  if (isDrawStillOffered(game, botMoveToken(game)) && !drawAnswers.has(gameId)) {
    void answerDraw(game);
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
  cancelDrawAnswer(gameId);
  failedAt.delete(gameId);
  drawDeclinedAtPly.delete(gameId);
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

function cancelDrawAnswer(gameId: string): void {
  const answer = drawAnswers.get(gameId);
  if (!answer) return;
  drawAnswers.delete(gameId);
  answer.controller.abort();
}

/** The game is still the one the search was for, active, at the same position, bot to move. */
function isStillCurrent(game: Game, token: string): boolean {
  return findGame(game.gameId) === game && isBotTurn(game) && botMoveToken(game) === token;
}

/** The player's draw offer is still open, in the same game, at the same position. */
function isDrawStillOffered(game: Game, token: string): boolean {
  const bot = game.bot;
  return (
    bot !== null &&
    findGame(game.gameId) === game &&
    game.status === 'active' &&
    game.drawOffer === getOppositeColor(bot.color) &&
    botMoveToken(game) === token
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

    // The human pace, but never more than time left / 30: in time trouble the bot just moves.
    const answeredAt = Date.now();
    const waitMs = Math.min(
      humanPaceDelayMs(answeredAt - turnStartedAt),
      getRemainingMs(game.clock, bot.color, answeredAt) / 30,
    );
    if (waitMs > 0) await delay(waitMs, signal);
    // An open draw offer is answered first (accepting it ends the game: the move is dropped).
    await drawAnswers.get(gameId)?.done;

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

/** The game's character, if it plays with a style (a style other than balanced, some tolerance). */
function styledCharacterOf(characterId: string | null): BotCharacter | undefined {
  const character = findCharacter(characterId);
  return character && character.style !== 'balanced' && character.toleranceCp > 0
    ? character
    : undefined;
}

/** Play the engine's move through makeMove; an illegal one is an engine failure. */
function playOrReport(game: Game, uciMove: string): void {
  try {
    makeMove(game.gameId, BOT_PLAYER_ID, toMoveRequest(uciMove));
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
    abortBotGame(game.gameId, 'engine_failure');
    return;
  }
  failedAt.set(game.gameId, token);
  logger.warn('bot engine failure: retrying', { ...failure, token });
  if (isStillCurrent(game, token) && !pending.has(game.gameId)) void playBotMove(game);
}

/**
 * Answer the player's open draw offer (game/bot-draw.ts). A decline is remembered, so the next
 * offers within 5 moves are declined without a search. An engine error declines (the game goes
 * on; it is not an engine failure of the bot's move).
 */
async function answerDraw(game: Game): Promise<void> {
  const bot = game.bot!;
  const { gameId } = game;
  const token = botMoveToken(game);
  const ply = game.moves.length;
  const controller = new AbortController();
  let settle!: () => void;
  const answer: PendingDrawAnswer = {
    token,
    controller,
    done: new Promise<void>((resolve) => (settle = resolve)),
  };
  drawAnswers.set(gameId, answer);

  try {
    // Answer after the offer's own update has reached the browsers.
    await Promise.resolve();
    let accept = false;
    let basis: 'repeat_offer' | 'material' | 'evaluation' | 'engine_error';
    if (isRepeatOffer(ply, drawDeclinedAtPly.get(gameId))) {
      basis = 'repeat_offer';
    } else if (!isDrawableMaterial(game.fen)) {
      basis = 'material';
    } else {
      try {
        const evaluation = await getEngine().evaluate(STARTING_FEN, DRAW_EVAL_MS, {
          moves: game.moves.map(toUci),
          priority: 'move',
          signal: controller.signal,
        });
        accept = botAcceptsDraw(evaluation, game.turn === bot.color, game.fen);
        basis = 'evaluation';
      } catch (error) {
        if (controller.signal.aborted || error instanceof EngineAbortedError) return;
        logger.warn('bot draw evaluation failed: declined', {
          gameId,
          code: error instanceof EngineError ? error.code : 'ENGINE_FAILED',
        });
        basis = 'engine_error';
      }
    }

    if (drawAnswers.get(gameId) !== answer) return; // cancelled meanwhile
    drawAnswers.delete(gameId);
    if (!isDrawStillOffered(game, token)) return;
    if (accept) {
      acceptDraw(gameId, BOT_PLAYER_ID);
    } else {
      drawDeclinedAtPly.set(gameId, ply);
      declineDraw(gameId, BOT_PLAYER_ID);
    }
    logger.info('bot answered a draw offer', { gameId, accepted: accept, basis });
  } catch (error) {
    // The game ended at the same moment (e.g. on time): nothing to answer any more.
    logger.info('bot draw answer not given', {
      gameId,
      code: error instanceof AppError ? error.code : undefined,
    });
  } finally {
    if (drawAnswers.get(gameId) === answer) drawAnswers.delete(gameId);
    settle();
  }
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

/** Forget every search, draw answer and per-game record. For tests and shutdown. */
export function clearBotSearches(): void {
  const gameIds = new Set([
    ...pending.keys(),
    ...drawAnswers.keys(),
    ...failedAt.keys(),
    ...drawDeclinedAtPly.keys(),
    ...lastSearch.keys(),
    ...activeGames,
  ]);
  for (const gameId of gameIds) forgetGame(gameId);
}
