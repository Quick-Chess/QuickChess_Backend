/**
 * The rules of a game against the computer (GitHub issue #61), with the FakeEngine: draw
 * answers, the away limit, the aborted opening, no rematch, the out-of-time log, and the bot's
 * clock over a long game. The timing rules run on jest's fake timers.
 */
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  EngineBusyError,
  FakeEngine,
  resolveBotStrength,
  setEngine,
  type Engine,
  type SearchRequest,
} from '../../../src/engine/index.js';
import { DRAW_EVAL_MS } from '../../../src/game/bot-draw.js';
import { legalUciMoves } from '../../../src/game/chess-rules.js';
import { STARTING_FEN, type Game, type Player } from '../../../src/game/types.js';
import { setLogListener, type LogDetails } from '../../../src/lib/logger/index.js';
import { onGameRemoved } from '../../../src/services/game-events.js';
import { waitForGameSaves } from '../../../src/services/game-records.service.js';
import {
  clearBotSearches,
  onBotEngineFailure,
  startBotPlayer,
  toMoveRequest,
  toUci,
  type BotEngineFailure,
} from '../../../src/services/bot-player.service.js';
import {
  abortBotGame,
  acceptRematch,
  clearGames,
  createGame,
  createBotGame,
  declineRematch,
  findGame,
  makeMove,
  offerDraw,
  offerRematch,
  resign,
  syncPresence,
} from '../../../src/services/games.service.js';
import { clearSavedGames, savedGames } from '../../support/memory-repositories.js';

jest.setTimeout(20_000);

const LIMITS = { eloRange: { min: 1320, max: 3190 }, maxMovetimeMs: 1_500 };
const LEVEL_1 = resolveBotStrength({ level: 1 }, LIMITS);
/** Few pieces: White two rooks and a bishop (13), Black a queen and a knight (12). */
const ENDGAME_FEN = '3qk1n1/pppp4/8/8/8/8/PPPP4/R1B1K2R w - - 0 1';

const newPlayer = (): Player => {
  const playerId = randomUUID();
  return { playerId, name: `player-${playerId.slice(0, 4)}` };
};

async function eventually(check: () => boolean, timeoutMs = 5_000): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) throw new Error('condition not met in time');
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}

const pause = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** The engine's draw evaluations (its move searches think for the level's 50 ms). */
const evaluations = (fake: FakeEngine): SearchRequest[] =>
  fake.requests.filter((request) => request.movetimeMs === DRAW_EVAL_MS);

let engine: FakeEngine;
let stopBotPlayer: () => void;
let failures: BotEngineFailure[];
let stopFailures: () => void;

beforeEach(() => {
  clearGames();
  clearBotSearches();
  clearSavedGames();
  engine = new FakeEngine();
  setEngine(engine);
  failures = [];
  stopFailures = onBotEngineFailure((_game, failure) => failures.push(failure));
  stopBotPlayer = startBotPlayer();
});

afterEach(() => {
  stopBotPlayer();
  stopFailures();
  clearGames();
  setEngine(undefined);
  setLogListener(undefined);
  jest.useRealTimers();
});

/** A bot game where the player (White) has played e4 and the bot has answered. */
async function gameAfterFirstMoves(): Promise<{ game: Game; player: Player }> {
  const player = newPlayer();
  const game = createBotGame(player, 'white', LEVEL_1, null);
  makeMove(game.gameId, player.playerId, { from: 'e2', to: 'e4' });
  await eventually(() => game.moves.length === 2);
  return { game, player };
}

/** The player plays a legal move, a different one each time (so no position repeats). */
function playerMoves(game: Game, player: Player): void {
  const legal = legalUciMoves(STARTING_FEN, game.moves.map(toUci));
  makeMove(
    game.gameId,
    player.playerId,
    toMoveRequest(legal[(game.moves.length * 7) % legal.length]!),
  );
}

describe('draw offers: the bot answers by its evaluation', () => {
  it('accepts when it is not better and few pieces are left, within about 2 s', async () => {
    // The engine scores for the side to move (the player): +0.5 for them is −0.5 for the bot.
    engine = new FakeEngine({ evalCp: () => 50 });
    setEngine(engine);
    const { game, player } = await gameAfterFirstMoves();
    game.fen = ENDGAME_FEN;

    const offeredAt = Date.now();
    offerDraw(game.gameId, player.playerId);
    expect(game.drawOffer).toBe('white'); // the offer is sent first, as with a person
    await eventually(() => game.status === 'finished');
    expect(Date.now() - offeredAt).toBeLessThan(2_000);
    expect(game.result).toEqual({ winner: null, reason: 'draw_agreed' });
    expect(evaluations(engine)).toHaveLength(1);
    expect(evaluations(engine)[0]).toMatchObject({ moves: ['e2e4', 'a7a5'], priority: 'move' });
  });

  it('declines when it is better; a repeat offer within 5 moves is declined without a search', async () => {
    engine = new FakeEngine({ evalCp: () => -50 }); // the bot is +0.5
    setEngine(engine);
    const { game, player } = await gameAfterFirstMoves();
    game.fen = ENDGAME_FEN;

    offerDraw(game.gameId, player.playerId);
    await eventually(() => game.drawOffer === null);
    expect(game.status).toBe('active');
    expect(evaluations(engine)).toHaveLength(1);

    // Two moves later: declined at once.
    playerMoves(game, player);
    await eventually(() => game.moves.length === 4);
    game.fen = ENDGAME_FEN;
    offerDraw(game.gameId, player.playerId);
    await eventually(() => game.drawOffer === null);
    expect(evaluations(engine)).toHaveLength(1);

    // More than 5 moves after that decline: evaluated again.
    while (game.moves.length < 16) {
      const plies = game.moves.length;
      playerMoves(game, player);
      await eventually(() => game.moves.length === plies + 2);
    }
    game.fen = ENDGAME_FEN;
    offerDraw(game.gameId, player.playerId);
    await eventually(() => game.drawOffer === null);
    expect(evaluations(engine)).toHaveLength(2);
    expect(failures).toEqual([]);
  });

  it('declines at once, without a search, while many pieces are on the board', async () => {
    const { game, player } = await gameAfterFirstMoves();
    const offeredAt = Date.now();
    offerDraw(game.gameId, player.playerId);
    await eventually(() => game.drawOffer === null);
    expect(Date.now() - offeredAt).toBeLessThan(200);
    expect(evaluations(engine)).toHaveLength(0);
    expect(game.status).toBe('active');
  });

  it('on its own turn, it answers before moving: an accepted draw drops its move', async () => {
    const slowEvaluation: Engine = {
      bestMove: (request) => engine.bestMove(request),
      evaluate: async () => {
        await pause(700); // longer than the 400 ms pace before its move
        return { evalCp: 0 };
      },
      status: () => engine.status(),
      warmUp: () => engine.warmUp(),
      stop: () => engine.stop(),
    };
    setEngine(slowEvaluation);
    const player = newPlayer();
    const game = createBotGame(player, 'white', LEVEL_1, null);
    makeMove(game.gameId, player.playerId, { from: 'e2', to: 'e4' });
    game.fen = ENDGAME_FEN;
    offerDraw(game.gameId, player.playerId);

    await eventually(() => game.status === 'finished');
    expect(game.result).toEqual({ winner: null, reason: 'draw_agreed' });
    expect(game.moves).toHaveLength(1);
  });

  it('on its own turn, a declined offer is followed by its move', async () => {
    engine = new FakeEngine({ evalCp: () => 80 }); // the bot to move, +0.8
    setEngine(engine);
    const player = newPlayer();
    const game = createBotGame(player, 'white', LEVEL_1, null);
    makeMove(game.gameId, player.playerId, { from: 'e2', to: 'e4' });
    game.fen = ENDGAME_FEN;
    offerDraw(game.gameId, player.playerId);
    await eventually(() => game.moves.length === 2);
    expect(game.drawOffer).toBeNull();
    expect(game.status).toBe('active');
    expect(evaluations(engine)).toHaveLength(1);
  });

  it('the player moving before the answer withdraws the offer: the evaluation is aborted', async () => {
    engine = new FakeEngine({ delayMs: 150, evalCp: () => 50 });
    setEngine(engine);
    const { game, player } = await gameAfterFirstMoves();
    game.fen = ENDGAME_FEN;
    offerDraw(game.gameId, player.playerId);
    await eventually(() => evaluations(engine).length === 1);
    playerMoves(game, player);

    expect(evaluations(engine)[0]?.signal?.aborted).toBe(true);
    await eventually(() => game.moves.length === 4);
    expect(game.status).toBe('active');
  });

  it('an engine error declines the offer; the game goes on and nothing is aborted', async () => {
    setEngine({
      bestMove: (request) => engine.bestMove(request),
      evaluate: () => Promise.reject(new EngineBusyError()),
      status: () => engine.status(),
      warmUp: () => engine.warmUp(),
      stop: () => engine.stop(),
    });
    const { game, player } = await gameAfterFirstMoves();
    game.fen = ENDGAME_FEN;
    offerDraw(game.gameId, player.playerId);
    await eventually(() => game.drawOffer === null);
    expect(game.status).toBe('active');
    expect(failures).toEqual([]);
  });

  it('the bot never offers a draw and never resigns', async () => {
    const { game, player } = await gameAfterFirstMoves();
    for (let round = 0; round < 3; round++) {
      const plies = game.moves.length;
      playerMoves(game, player);
      await eventually(() => game.moves.length === plies + 2);
      expect(game.drawOffer).toBeNull();
    }
    expect(game.status).toBe('active');
  });
});

describe('no rematch with the computer', () => {
  it('rematch messages → 409 NOT_ALLOWED_IN_BOT_GAME', () => {
    const player = newPlayer();
    const game = createBotGame(player, 'white', LEVEL_1, null);
    for (const action of [offerRematch, acceptRematch, declineRematch]) {
      expect(() => action(game.gameId, player.playerId)).toThrow(
        expect.objectContaining({ statusCode: 409, code: 'NOT_ALLOWED_IN_BOT_GAME' }),
      );
    }
    resign(game.gameId, player.playerId);
    expect(() => offerRematch(game.gameId, player.playerId)).toThrow(
      expect.objectContaining({ code: 'NOT_ALLOWED_IN_BOT_GAME' }),
    );
  });

  it('a finished bot game leaves memory right after its final state (no 60 s window)', async () => {
    const removed: string[] = [];
    const stop = onGameRemoved((gameId) => removed.push(gameId));
    const player = newPlayer();
    const game = createBotGame(player, 'white', LEVEL_1, null);
    resign(game.gameId, player.playerId);
    expect(findGame(game.gameId)).toBe(game); // the final state goes out first
    await pause(20);
    expect(findGame(game.gameId)).toBeUndefined();
    expect(removed).toEqual([game.gameId]);
    expect(game.rematch.closed).toBe(true);
    stop();
  });
});

describe('the bot’s clock', () => {
  it('in time trouble the 400 ms pace shrinks to time left / 30: the bot just moves', async () => {
    const player = newPlayer();
    const game = createBotGame(player, 'white', LEVEL_1, null);
    makeMove(game.gameId, player.playerId, { from: 'e2', to: 'e4' });
    game.clock.blackMs = 3_000; // the bot has 3 s left: at most 100 ms of pace
    const movedAt = Date.now();
    await eventually(() => game.moves.length === 2);
    expect(Date.now() - movedAt).toBeLessThan(300);
    expect(game.status).toBe('active');
  });

  it('resigning during the pace wait drops the answer: nothing is played', async () => {
    const player = newPlayer();
    const game = createBotGame(player, 'white', LEVEL_1, null);
    makeMove(game.gameId, player.playerId, { from: 'e2', to: 'e4' });
    await eventually(() => engine.requests.length === 1); // answered; now the 400 ms pace
    await pause(50);
    resign(game.gameId, player.playerId);
    await pause(500);
    expect(game.moves).toHaveLength(1);
    expect(failures).toEqual([]);
  });

  it('with time to spare the pace stays: no reply sooner than 400 ms', async () => {
    const player = newPlayer();
    const game = createBotGame(player, 'white', LEVEL_1, null);
    const movedAt = Date.now();
    makeMove(game.gameId, player.playerId, { from: 'e2', to: 'e4' });
    await eventually(() => game.moves.length === 2);
    expect(Date.now() - movedAt).toBeGreaterThanOrEqual(390);
  });
});

describe('abortBotGame', () => {
  it('only an active bot game is aborted', () => {
    const people = createGame(newPlayer(), 'white');
    abortBotGame(people.gameId, 'engine_failure');
    expect(people.status).toBe('waiting');
    abortBotGame('no-such-game', 'engine_failure'); // nothing to do

    const player = newPlayer();
    const game = createBotGame(player, 'white', LEVEL_1, null);
    resign(game.gameId, player.playerId);
    abortBotGame(game.gameId, 'engine_failure');
    expect(game.result).toEqual({ winner: 'black', reason: 'resignation' });
  });

  it('a deadline that passed first decides the result, not the failure', () => {
    const player = newPlayer();
    const game = createBotGame(player, 'white', LEVEL_1, null);
    game.firstMoveDeadline = Date.now() - 1; // its timer has not fired yet
    abortBotGame(game.gameId, 'engine_failure');
    expect(game.result).toEqual({
      winner: null,
      reason: 'aborted',
      abortedBecause: 'no_first_move',
    });
  });
});

describe('time rules in bot games (fake timers)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });

  it('the player may be away 5 minutes (BOT_ABANDON_TIMEOUT_MS), then loses', async () => {
    const player = newPlayer();
    const game = createBotGame(player, 'white', LEVEL_1, null);
    makeMove(game.gameId, player.playerId, { from: 'e2', to: 'e4' });
    await jest.advanceTimersByTimeAsync(1_000);
    expect(game.moves).toHaveLength(2);

    expect(syncPresence(game, { white: false, black: false })).toBe(true);
    expect(game.disconnectDeadline.white).toBe(Date.now() + 300_000);
    expect(game.disconnectDeadline.black).toBeNull(); // the bot is always there
    await jest.advanceTimersByTimeAsync(299_000);
    expect(game.status).toBe('active'); // a person's game would have ended after 60 s

    await jest.advanceTimersByTimeAsync(1_000);
    expect(game.result).toEqual({ winner: 'black', reason: 'disconnected' });
  });

  it('coming back within the limit cancels the countdown', async () => {
    const player = newPlayer();
    const game = createBotGame(player, 'white', LEVEL_1, null);
    makeMove(game.gameId, player.playerId, { from: 'e2', to: 'e4' });
    await jest.advanceTimersByTimeAsync(1_000);
    syncPresence(game, { white: false, black: false });
    await jest.advanceTimersByTimeAsync(200_000);
    syncPresence(game, { white: true, black: false });
    expect(game.disconnectDeadline.white).toBeNull();
    await jest.advanceTimersByTimeAsync(200_000);
    expect(game.status).toBe('active');
  });

  it('no opening move within 60 s → aborted: no winner, saved as aborted', async () => {
    const game = createBotGame(newPlayer(), 'white', LEVEL_1, null);
    await jest.advanceTimersByTimeAsync(59_999);
    expect(game.status).toBe('active');
    await jest.advanceTimersByTimeAsync(1);
    expect(game.result).toEqual({
      winner: null,
      reason: 'aborted',
      abortedBecause: 'no_first_move',
    });
    await waitForGameSaves();
    expect(savedGames()[0]?.game).toMatchObject({ endReason: 'aborted', winner: null });
  });

  it('a bot playing White that never moves (a hung engine) is aborted too, not a loss', async () => {
    engine.failNext('hang');
    const game = createBotGame(newPlayer(), 'black', LEVEL_1, null);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(game.result).toEqual({
      winner: null,
      reason: 'aborted',
      abortedBecause: 'no_first_move',
    });
    expect(engine.requests[0]?.signal?.aborted).toBe(true);
  });

  it('a bot that runs out of time loses on time, with a warn log of its search and queue', async () => {
    const logs: LogDetails[] = [];
    setLogListener((entry) => logs.push(entry.details));
    const player = newPlayer();
    const game = createBotGame(player, 'white', LEVEL_1, null);
    makeMove(game.gameId, player.playerId, { from: 'e2', to: 'e4' });
    await jest.advanceTimersByTimeAsync(1_000);
    engine.failNext('hang'); // an overloaded server: no answer before the clock runs out
    makeMove(game.gameId, player.playerId, { from: 'd2', to: 'd4' });

    await jest.advanceTimersByTimeAsync(600_000);
    expect(game.result).toEqual({ winner: 'white', reason: 'timeout' });
    const warning = logs.find((details) => details.message === 'bot ran out of time');
    expect(warning).toMatchObject({
      level: 'warn',
      service: 'bot-player',
      context: { gameId: game.gameId },
      data: { moves: 3, lastQueueWaitMs: 0 },
    });
    expect((warning?.data as { searchRunningMs: number }).searchRunningMs).toBeGreaterThan(590_000);
  });

  it('an engine that takes its whole budget never runs out of time over 150 moves (10+0)', async () => {
    // Seeded random moves for both sides, so the game is long and the same every run.
    let seed = 1; // reaches 150 moves without a chess ending
    const random = () => {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      return seed / 2_147_483_648;
    };
    const pick = (moves: readonly string[]) => {
      const legal = legalUciMoves(STARTING_FEN, moves);
      return legal[Math.floor(random() * legal.length)]!;
    };
    const thinking: SearchRequest[] = [];
    setEngine({
      bestMove: (request) => {
        thinking.push(request);
        // Thinks for the whole budget it is given.
        const fake = new FakeEngine({
          delayMs: request.movetimeMs,
          move: (r) => pick(r.moves ?? []),
        });
        return fake.bestMove(request);
      },
      evaluate: (...args) => engine.evaluate(...args),
      status: () => engine.status(),
      warmUp: () => engine.warmUp(),
      stop: () => engine.stop(),
    });
    // The longest think time there is (a custom Elo at BOT_MAX_MOVETIME_MS), the bot as White.
    const strength = resolveBotStrength({ elo: 2400, thinkMs: 1_500 }, LIMITS);
    const player = newPlayer();
    const game = createBotGame(player, 'black', strength, null);

    const botMoves = () => Math.ceil(game.moves.length / 2);
    while (game.status === 'active' && botMoves() < 150) {
      if (game.turn === 'black') {
        makeMove(game.gameId, player.playerId, toMoveRequest(pick(game.moves.map(toUci))));
      } else {
        await jest.advanceTimersByTimeAsync(50);
      }
    }

    expect(game.result).toBeNull();
    expect(botMoves()).toBeGreaterThanOrEqual(150);
    expect(thinking.every((r) => r.movetimeMs >= 50 && r.movetimeMs <= 1_500)).toBe(true);
    // Every one of its moves used its whole budget, and time is left.
    expect(game.clock.whiteMs).toBeGreaterThan(0);
    const spent = 600_000 - game.clock.whiteMs;
    // No clock runs before White's first move, so that one costs nothing.
    const budgets = thinking.slice(1).reduce((sum, r) => sum + r.movetimeMs, 0);
    expect(spent).toBeGreaterThanOrEqual(budgets);
  });
});
