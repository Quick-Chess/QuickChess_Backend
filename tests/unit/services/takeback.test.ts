/**
 * Takebacks in bot games (GitHub issue #94), with the FakeEngine and the bot loop: on the
 * player's turn (2 plies), while the bot thinks (1 ply, its late answer dropped), back to the
 * start, nothing to take back, the clocks, draw offers, the errors, the rate limit, and the
 * saved game.
 */
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { FakeEngine, resolveBotStrength, setEngine } from '../../../src/engine/index.js';
import { getRemainingMs } from '../../../src/game/clock.js';
import { STARTING_FEN, type Game, type Player } from '../../../src/game/types.js';
import { waitForGameSaves } from '../../../src/services/game-records.service.js';
import {
  clearBotSearches,
  getPendingBotSearches,
  startBotPlayer,
} from '../../../src/services/bot-player.service.js';
import {
  gameManager,
  TAKEBACK_INTERVAL_MS,
  getGameView,
} from '../../../src/services/game-manager.js';
import { clearSavedGames, savedGames } from '../../support/memory-repositories.js';

jest.setTimeout(15_000);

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
const sans = (game: Game) => game.moves.map((move) => move.san);

let engine: FakeEngine;
let stopBotPlayer: () => void;

beforeEach(() => {
  gameManager.clear();
  clearBotSearches();
  clearSavedGames();
  engine = new FakeEngine();
  setEngine(engine);
  stopBotPlayer = startBotPlayer();
});

afterEach(() => {
  stopBotPlayer();
  gameManager.clear();
  setEngine(undefined);
  jest.useRealTimers();
});

/** The player is White and has played e4 and d4; the bot answered both (a5, a4). */
async function gameOnPlayersTurn(): Promise<{ game: Game; player: Player }> {
  const player = newPlayer();
  const game = gameManager.createBotGame(player, 'white', LEVEL_1, null);
  gameManager.makeMove(game.gameId, player.playerId, { from: 'e2', to: 'e4' });
  await eventually(() => game.moves.length === 2);
  gameManager.makeMove(game.gameId, player.playerId, { from: 'd2', to: 'd4' });
  await eventually(() => game.moves.length === 4);
  return { game, player };
}

describe('on the player’s turn: the bot’s move and the player’s move before it', () => {
  it('2 plies back, same side to move, takebacks counted, assisted', async () => {
    const { game, player } = await gameOnPlayersTurn();
    expect(sans(game)).toEqual(['e4', 'a5', 'd4', 'a4']);
    const fenAfterA5 = 'rnbqkbnr/1ppppppp/8/p7/4P3/8/PPPP1PPP/RNBQKBNR w KQkq - 0 2';

    gameManager.takeback(game.gameId, player.playerId);
    expect(sans(game)).toEqual(['e4', 'a5']);
    expect(game.fen).toBe(fenAfterA5);
    expect(game.turn).toBe('white');
    expect(game.takebacks).toBe(1);
    expect(getGameView(game)).toMatchObject({ takebacks: 1, assisted: true, fen: fenAfterA5 });

    // The game goes on from there: the player's new move, the bot's answer.
    gameManager.makeMove(game.gameId, player.playerId, { from: 'g1', to: 'f3' });
    await eventually(() => game.moves.length === 4);
    expect(sans(game)[2]).toBe('Nf3');
    expect(game.status).toBe('active');
  });

  it('the clocks aren’t restored: the player’s clock keeps running as it was', async () => {
    const { game, player } = await gameOnPlayersTurn();
    const before = { ...game.clock };
    gameManager.takeback(game.gameId, player.playerId);
    expect(game.clock).toEqual(before); // the same running clock, the same times
    expect(game.clock.running).toBe('white');
  });

  it('back to the start: no clock runs, and White has a new 60 s for the opening move', async () => {
    const player = newPlayer();
    const game = gameManager.createBotGame(player, 'white', LEVEL_1, null);
    gameManager.makeMove(game.gameId, player.playerId, { from: 'e2', to: 'e4' });
    await eventually(() => game.moves.length === 2);
    const blackMsBefore = getRemainingMs(game.clock, 'black', Date.now());

    gameManager.takeback(game.gameId, player.playerId);
    expect(game.moves).toEqual([]);
    expect(game.fen).toBe(STARTING_FEN);
    expect(game.clock.running).toBeNull();
    expect(game.clock.blackMs).toBeLessThanOrEqual(blackMsBefore); // the bot's time stays spent
    expect(game.firstMoveDeadline).toBeGreaterThan(Date.now() + 59_000);
  });
});

describe('while the bot is thinking: the player’s last move', () => {
  it('1 ply back; the search is aborted and its late answer is never played', async () => {
    engine = new FakeEngine({ delayMs: 200 });
    setEngine(engine);
    const player = newPlayer();
    const game = gameManager.createBotGame(player, 'white', LEVEL_1, null);
    gameManager.makeMove(game.gameId, player.playerId, { from: 'e2', to: 'e4' });
    await eventually(() => game.moves.length === 2);
    gameManager.makeMove(game.gameId, player.playerId, { from: 'd2', to: 'd4' });
    expect(getPendingBotSearches()).toBe(1);
    const search = engine.requests.at(-1)!;

    gameManager.takeback(game.gameId, player.playerId);
    expect(search.signal?.aborted).toBe(true);
    expect(sans(game)).toEqual(['e4', 'a5']);
    expect(game.turn).toBe('white');
    // The player's clock runs again; the bot's thinking time stays spent.
    expect(game.clock.running).toBe('white');

    await pause(700);
    expect(sans(game)).toEqual(['e4', 'a5']); // nothing played behind the player's back
    expect(getPendingBotSearches()).toBe(0);
  });

  it('taking back the opening move: back to the start, no clock running', async () => {
    engine = new FakeEngine({ delayMs: 200 });
    setEngine(engine);
    const player = newPlayer();
    const game = gameManager.createBotGame(player, 'white', LEVEL_1, null);
    gameManager.makeMove(game.gameId, player.playerId, { from: 'e2', to: 'e4' });
    gameManager.takeback(game.gameId, player.playerId);
    expect(game.moves).toEqual([]);
    expect(game.clock.running).toBeNull();
    expect(game.firstMoveDeadline).not.toBeNull();
    await pause(700);
    expect(game.moves).toEqual([]);
  });

  it('the bot plays White: after a takeback on its turn it searches the new position', async () => {
    engine = new FakeEngine({ delayMs: 100 });
    setEngine(engine);
    const player = newPlayer();
    const game = gameManager.createBotGame(player, 'black', LEVEL_1, null);
    await eventually(() => game.moves.length === 1); // the bot's opening move
    gameManager.makeMove(game.gameId, player.playerId, { from: 'e7', to: 'e5' });
    await eventually(() => game.moves.length === 3);

    // The player's turn: the bot's 2nd move and the player's e5 go.
    gameManager.takeback(game.gameId, player.playerId);
    expect(game.moves).toHaveLength(1);
    expect(game.turn).toBe('black');
    gameManager.makeMove(game.gameId, player.playerId, { from: 'd7', to: 'd5' });
    await eventually(() => game.moves.length === 3);
    expect(sans(game)[1]).toBe('d5');
  });
});

describe('when there is nothing to take back, and the errors', () => {
  it('409 TAKEBACK_NOT_AVAILABLE: no move yet, or the bot (White) has played only its first', async () => {
    const white = newPlayer();
    const asWhite = gameManager.createBotGame(white, 'white', LEVEL_1, null);
    expect(() => gameManager.takeback(asWhite.gameId, white.playerId)).toThrow(
      expect.objectContaining({ statusCode: 409, code: 'TAKEBACK_NOT_AVAILABLE' }),
    );

    const black = newPlayer();
    const asBlack = gameManager.createBotGame(black, 'black', LEVEL_1, null);
    await eventually(() => asBlack.moves.length === 1);
    expect(() => gameManager.takeback(asBlack.gameId, black.playerId)).toThrow(
      expect.objectContaining({ code: 'TAKEBACK_NOT_AVAILABLE' }),
    );
    expect(asBlack.moves).toHaveLength(1);
    expect(asBlack.takebacks).toBe(0);
  });

  it('409 NOT_A_BOT_GAME in a game between two people', () => {
    const alice = newPlayer();
    const bob = newPlayer();
    const game = gameManager.createGame(alice, 'white');
    gameManager.joinAsPlayer(game.gameId, bob);
    gameManager.makeMove(game.gameId, alice.playerId, { from: 'e2', to: 'e4' });
    expect(() => gameManager.takeback(game.gameId, bob.playerId)).toThrow(
      expect.objectContaining({ statusCode: 409, code: 'NOT_A_BOT_GAME' }),
    );
    expect(game.moves).toHaveLength(1);
  });

  // A finished game has left memory (GitHub issue #177): GAME_NOT_FOUND.
  it('GAME_OVER while the finished game is saved, then GAME_NOT_FOUND (#221); for someone else GAME_NOT_FOUND (#188)', async () => {
    const { game, player } = await gameOnPlayersTurn();
    expect(() => gameManager.takeback(game.gameId, newPlayer().playerId)).toThrow(
      expect.objectContaining({ code: 'GAME_NOT_FOUND' }),
    );
    gameManager.resign(game.gameId, player.playerId);
    expect(() => gameManager.takeback(game.gameId, player.playerId)).toThrow(
      expect.objectContaining({ code: 'GAME_OVER' }),
    );
    await waitForGameSaves();
    expect(() => gameManager.takeback(game.gameId, player.playerId)).toThrow(
      expect.objectContaining({ code: 'GAME_NOT_FOUND' }),
    );
  });

  it('429 TAKEBACK_TOO_SOON: one takeback a second per game', async () => {
    jest.useFakeTimers({ doNotFake: ['setImmediate', 'nextTick'] });
    const player = newPlayer();
    const game = gameManager.createBotGame(player, 'white', LEVEL_1, null);
    for (const [from, to] of [
      ['e2', 'e4'],
      ['d2', 'd4'],
    ] as const) {
      gameManager.makeMove(game.gameId, player.playerId, { from, to });
      await jest.advanceTimersByTimeAsync(1_000);
    }
    expect(game.moves).toHaveLength(4);
    expect(game.lastTakebackAt).toBeNull();

    gameManager.takeback(game.gameId, player.playerId);
    // Kept on the game itself (#217: the game manager's only map is the games map).
    expect(game.lastTakebackAt).toBe(Date.now());
    expect(() => gameManager.takeback(game.gameId, player.playerId)).toThrow(
      expect.objectContaining({ statusCode: 429, code: 'TAKEBACK_TOO_SOON' }),
    );
    expect(game.moves).toHaveLength(2);
    await jest.advanceTimersByTimeAsync(TAKEBACK_INTERVAL_MS);
    gameManager.takeback(game.gameId, player.playerId);
    expect(game.moves).toHaveLength(0);
    expect(game.takebacks).toBe(2);
  });
});

describe('the saved game', () => {
  it('only the final line, with the takeback count; assisted', async () => {
    const { game, player } = await gameOnPlayersTurn();
    gameManager.takeback(game.gameId, player.playerId);
    gameManager.resign(game.gameId, player.playerId);
    await waitForGameSaves();
    const [saved] = savedGames();
    expect(saved?.game).toMatchObject({ moveCount: 2, takebackCount: 1, assisted: true });
    expect(saved?.moves.map((move) => move.san)).toEqual(['e4', 'a5']);
  });

  it('a game without takebacks is not assisted', async () => {
    const { game, player } = await gameOnPlayersTurn();
    expect(getGameView(game).assisted).toBe(false);
    gameManager.resign(game.gameId, player.playerId);
    await waitForGameSaves();
    expect(savedGames()[0]?.game).toMatchObject({ takebackCount: 0, assisted: false });
  });
});
