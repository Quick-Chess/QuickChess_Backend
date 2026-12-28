/**
 * The rules of a game against the computer (GitHub issue #61), with the FakeEngine: no draw
 * offers (#185), the away limit, the aborted opening, the end of the game, the out-of-time log, and the bot's
 * clock over a long game. The timing rules run on jest's fake timers.
 */
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  FakeEngine,
  resolveBotStrength,
  setEngine,
  type SearchRequest,
} from '../../../src/engine/index.js';
import { legalUciMoves } from '../../../src/game/chess-rules.js';
import { STARTING_FEN, type Game, type Player } from '../../../src/game/types.js';
import { setLogListener, type LogDetails } from '../../../src/lib/logger/index.js';
import { onGameRemoved } from '../../../src/services/game-events.js';
import { waitForGameSaves } from '../../../src/services/game-manager.js';
import {
  clearBotSearches,
  startBotPlayer,
  toMoveRequest,
  toUci,
} from '../../../src/services/bot-player.service.js';
import { gameManager } from '../../../src/services/game-manager.js';
import { clearSavedGames, savedGames } from '../../support/memory-repositories.js';

jest.setTimeout(20_000);

const LIMITS = { eloRange: { min: 1320, max: 3190 }, maxMovetimeMs: 1_500 };
const LEVEL_1 = resolveBotStrength({ level: 1 }, LIMITS);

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

let engine: FakeEngine;
let stopBotPlayer: () => void;
/** An engine failure as the bot logs it (#234: read from the logs; no failure listener). */
interface LoggedFailure {
  gameId: unknown;
  code: unknown;
  message: unknown;
}
const FAILURE_LOGS = ['bot engine failure: retrying', 'bot engine failed again: game aborted'];
let failures: LoggedFailure[];

beforeEach(() => {
  gameManager.clear();
  clearBotSearches();
  clearSavedGames();
  engine = new FakeEngine();
  setEngine(engine);
  failures = [];
  setLogListener(({ details }) => {
    if (!FAILURE_LOGS.includes(details.message)) return;
    const { gameId } = details.context;
    failures.push({ gameId, code: details.data.code, message: details.data.message });
  });
  stopBotPlayer = startBotPlayer();
});

afterEach(() => {
  stopBotPlayer();
  gameManager.clear();
  setEngine(undefined);
  setLogListener(undefined);
  jest.useRealTimers();
});

/** A bot game where the player (White) has played e4 and the bot has answered. */
async function gameAfterFirstMoves(): Promise<{ game: Game; player: Player }> {
  const player = newPlayer();
  const game = gameManager.createBotGame(player, 'white', LEVEL_1, null);
  gameManager.makeMove(game.gameId, player.playerId, { from: 'e2', to: 'e4' });
  await eventually(() => game.moves.length === 2);
  return { game, player };
}

/** The player plays a legal move, a different one each time (so no position repeats). */
function playerMoves(game: Game, player: Player): void {
  const legal = legalUciMoves(STARTING_FEN, game.moves.map(toUci));
  gameManager.makeMove(
    game.gameId,
    player.playerId,
    toMoveRequest(legal[(game.moves.length * 7) % legal.length]!),
  );
}

/** The code of the AppError that `action` throws. */
function codeOf(action: () => unknown): string | undefined {
  try {
    action();
  } catch (error) {
    return (error as { code?: string }).code;
  }
  return undefined;
}

describe('no draw offers in bot games (#185)', () => {
  it('offer, accept and decline are refused with NO_DRAW_IN_BOT_GAME; the game is unchanged', async () => {
    const { game, player } = await gameAfterFirstMoves();
    const requests = engine.requests.length;

    for (const action of ['offerDraw', 'acceptDraw', 'declineDraw'] as const) {
      expect(codeOf(() => gameManager[action](game.gameId, player.playerId))).toBe(
        'NO_DRAW_IN_BOT_GAME',
      );
    }

    expect(game.drawOffer).toBeNull();
    expect(game.status).toBe('active');
    expect(game.moves).toHaveLength(2);
    await pause(50);
    expect(engine.requests).toHaveLength(requests); // nothing asked of the engine
  });

  it('refused before any other draw rule: even before the first move (not DRAW_TOO_EARLY)', () => {
    const player = newPlayer();
    const game = gameManager.createBotGame(player, 'white', LEVEL_1, null);
    expect(codeOf(() => gameManager.offerDraw(game.gameId, player.playerId))).toBe(
      'NO_DRAW_IN_BOT_GAME',
    );
    expect(game.drawOffer).toBeNull();
  });

  it('on the bot’s turn too: the offer is refused and the bot still moves', async () => {
    const player = newPlayer();
    const game = gameManager.createBotGame(player, 'white', LEVEL_1, null);
    gameManager.makeMove(game.gameId, player.playerId, { from: 'e2', to: 'e4' });
    expect(codeOf(() => gameManager.offerDraw(game.gameId, player.playerId))).toBe(
      'NO_DRAW_IN_BOT_GAME',
    );
    await eventually(() => game.moves.length === 2);
    expect(game.status).toBe('active');
  });

  it('a finished bot game answers as any finished game, not with the bot-game refusal', async () => {
    const { game, player } = await gameAfterFirstMoves();
    gameManager.resign(game.gameId, player.playerId);
    expect(codeOf(() => gameManager.offerDraw(game.gameId, player.playerId))).not.toBe(
      'NO_DRAW_IN_BOT_GAME',
    );
  });

  it('games between people keep their draw offers: offer, decline, offer again, accept', () => {
    const [white, black] = [newPlayer(), newPlayer()];
    const game = gameManager.createGame(white, 'white');
    gameManager.joinAsPlayer(game.gameId, black);
    gameManager.makeMove(game.gameId, white.playerId, { from: 'e2', to: 'e4' });

    gameManager.offerDraw(game.gameId, white.playerId);
    expect(game.drawOffer).toBe('white');
    gameManager.declineDraw(game.gameId, black.playerId);
    expect(game.drawOffer).toBeNull();
    gameManager.offerDraw(game.gameId, white.playerId);
    gameManager.acceptDraw(game.gameId, black.playerId);
    expect(game.result).toEqual({ winner: null, reason: 'draw_agreed' });
  });

  it('automatic draws still end bot games: threefold repetition', async () => {
    // The bot (Black) answers knight moves with knight moves: g8f6, then back to g8.
    engine = new FakeEngine({
      move: (request) => ((request.moves?.length ?? 0) % 4 === 1 ? 'g8f6' : 'f6g8'),
    });
    setEngine(engine);
    const player = newPlayer();
    const game = gameManager.createBotGame(player, 'white', LEVEL_1, null);
    for (const [from, to] of [
      ['g1', 'f3'],
      ['f3', 'g1'],
      ['g1', 'f3'],
      ['f3', 'g1'],
    ] as const) {
      const plies = game.moves.length;
      gameManager.makeMove(game.gameId, player.playerId, { from, to });
      await eventually(() => game.moves.length === plies + 2 || game.status !== 'active');
    }
    expect(game.result).toEqual({ winner: null, reason: 'threefold_repetition' });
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

describe('the end of a bot game', () => {
  // Like every game since GitHub issue #177: out of memory at once, "removed" on the next tick.
  it('leaves memory once saved; the removed event follows its final state (#221)', async () => {
    const removed: string[] = [];
    const stop = onGameRemoved((gameId) => removed.push(gameId));
    const player = newPlayer();
    const game = gameManager.createBotGame(player, 'white', LEVEL_1, null);
    gameManager.resign(game.gameId, player.playerId);
    expect(gameManager.findGame(game.gameId)?.status).toBe('finished');
    expect(removed).toEqual([]); // the final state goes out first
    await waitForGameSaves();
    expect(gameManager.findGame(game.gameId)).toBeUndefined();
    expect(removed).toEqual([game.gameId]);
    stop();
  });
});

describe('the bot’s clock', () => {
  it('in time trouble the 400 ms pace shrinks to time left / 30: the bot just moves', async () => {
    const player = newPlayer();
    const game = gameManager.createBotGame(player, 'white', LEVEL_1, null);
    gameManager.makeMove(game.gameId, player.playerId, { from: 'e2', to: 'e4' });
    game.clock.blackMs = 3_000; // the bot has 3 s left: at most 100 ms of pace
    const movedAt = Date.now();
    await eventually(() => game.moves.length === 2);
    expect(Date.now() - movedAt).toBeLessThan(300);
    expect(game.status).toBe('active');
  });

  it('resigning during the pace wait drops the answer: nothing is played', async () => {
    const player = newPlayer();
    const game = gameManager.createBotGame(player, 'white', LEVEL_1, null);
    gameManager.makeMove(game.gameId, player.playerId, { from: 'e2', to: 'e4' });
    await eventually(() => engine.requests.length === 1); // answered; now the 400 ms pace
    await pause(50);
    gameManager.resign(game.gameId, player.playerId);
    await pause(500);
    expect(game.moves).toHaveLength(1);
    expect(failures).toEqual([]);
  });

  it('with time to spare the pace stays: no reply sooner than 400 ms', async () => {
    const player = newPlayer();
    const game = gameManager.createBotGame(player, 'white', LEVEL_1, null);
    const movedAt = Date.now();
    gameManager.makeMove(game.gameId, player.playerId, { from: 'e2', to: 'e4' });
    await eventually(() => game.moves.length === 2);
    expect(Date.now() - movedAt).toBeGreaterThanOrEqual(390);
  });
});

describe('abortBotGame', () => {
  it('only an active bot game is aborted', () => {
    const people = gameManager.createGame(newPlayer(), 'white');
    gameManager.abortBotGame(people.gameId, 'engine_failure');
    expect(people.status).toBe('waiting');
    gameManager.abortBotGame('no-such-game', 'engine_failure'); // nothing to do

    const player = newPlayer();
    const game = gameManager.createBotGame(player, 'white', LEVEL_1, null);
    gameManager.resign(game.gameId, player.playerId);
    gameManager.abortBotGame(game.gameId, 'engine_failure');
    expect(game.result).toEqual({ winner: 'black', reason: 'resignation' });
  });

  it('a deadline that passed first decides the result, not the failure', () => {
    const player = newPlayer();
    const game = gameManager.createBotGame(player, 'white', LEVEL_1, null);
    game.firstMoveDeadline = Date.now() - 1; // its timer has not fired yet
    gameManager.abortBotGame(game.gameId, 'engine_failure');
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
    const game = gameManager.createBotGame(player, 'white', LEVEL_1, null);
    gameManager.makeMove(game.gameId, player.playerId, { from: 'e2', to: 'e4' });
    await jest.advanceTimersByTimeAsync(1_000);
    expect(game.moves).toHaveLength(2);

    expect(gameManager.updatePresence(game, { white: false, black: false })).toBe(true);
    expect(game.disconnectDeadline.white).toBe(Date.now() + 300_000);
    expect(game.disconnectDeadline.black).toBeNull(); // the bot is always there
    await jest.advanceTimersByTimeAsync(299_000);
    expect(game.status).toBe('active'); // a person's game would have ended after 60 s

    await jest.advanceTimersByTimeAsync(1_000);
    expect(game.result).toEqual({ winner: 'black', reason: 'disconnected' });
  });

  it('coming back within the limit cancels the countdown', async () => {
    const player = newPlayer();
    const game = gameManager.createBotGame(player, 'white', LEVEL_1, null);
    gameManager.makeMove(game.gameId, player.playerId, { from: 'e2', to: 'e4' });
    await jest.advanceTimersByTimeAsync(1_000);
    gameManager.updatePresence(game, { white: false, black: false });
    await jest.advanceTimersByTimeAsync(200_000);
    gameManager.updatePresence(game, { white: true, black: false });
    expect(game.disconnectDeadline.white).toBeNull();
    await jest.advanceTimersByTimeAsync(200_000);
    expect(game.status).toBe('active');
  });

  it('no opening move within 60 s → aborted: no winner, saved as aborted', async () => {
    const game = gameManager.createBotGame(newPlayer(), 'white', LEVEL_1, null);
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
    const game = gameManager.createBotGame(newPlayer(), 'black', LEVEL_1, null);
    await jest.advanceTimersByTimeAsync(60_000);
    expect(game.result).toEqual({
      winner: null,
      reason: 'aborted',
      abortedBecause: 'no_first_move',
    });
    expect(engine.requests[0]?.signal?.aborted).toBe(true);
  });

  it('a bot that runs out of time loses on time, with a warn log of its running search', async () => {
    const logs: LogDetails[] = [];
    setLogListener((entry) => logs.push(entry.details));
    const player = newPlayer();
    const game = gameManager.createBotGame(player, 'white', LEVEL_1, null);
    gameManager.makeMove(game.gameId, player.playerId, { from: 'e2', to: 'e4' });
    await jest.advanceTimersByTimeAsync(1_000);
    engine.failNext('hang'); // an overloaded server: no answer before the clock runs out
    gameManager.makeMove(game.gameId, player.playerId, { from: 'd2', to: 'd4' });

    await jest.advanceTimersByTimeAsync(600_000);
    expect(game.result).toEqual({ winner: 'white', reason: 'timeout' });
    const warning = logs.find((details) => details.message === 'bot ran out of time');
    expect(warning).toMatchObject({
      level: 'warn',
      service: 'bot-player',
      context: { gameId: game.gameId },
      data: { moves: 3, searchRunning: true },
    });
    // #234: no search timings are kept on the game.
    expect(Object.keys(warning!.data)).toEqual(['moves', 'searchRunning']);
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
    const game = gameManager.createBotGame(player, 'black', strength, null);

    const botMoves = () => Math.ceil(game.moves.length / 2);
    while (game.status === 'active' && botMoves() < 150) {
      if (game.turn === 'black') {
        gameManager.makeMove(
          game.gameId,
          player.playerId,
          toMoveRequest(pick(game.moves.map(toUci))),
        );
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
