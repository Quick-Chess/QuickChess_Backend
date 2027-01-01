/**
 * Hints in bot games (GitHub issue #142), with the FakeEngine and the bot loop: 3 per game, then
 * HINT_LIMIT_REACHED; only on the player's move; one at a time; full strength at
 * BOT_HINT_MOVETIME_MS with priority 'hint'; a hint whose position changed (a move, a takeback,
 * the end) is dropped and not counted; an engine failure doesn't use one; the game becomes
 * Assisted, is saved with hints_used and hint_plies, and doesn't count in the record. Then the
 * queue order on a real pool (simulated processes): a bot move waiting goes before a hint.
 */
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { env } from '../../../src/config/env.js';
import { EnginePool } from '../../../src/engine/engine-pool.js';
import { FakeEngine, resolveBotStrength, setEngine } from '../../../src/engine/index.js';
import { EngineBusyError, type Engine } from '../../../src/engine/types.js';
import { getRemainingMs } from '../../../src/game/clock.js';
import type { Game, Player } from '../../../src/game/types.js';
import {
  clearBotHints,
  getPendingHints,
  requestHint,
  startBotHints,
} from '../../../src/services/bot-hints.service.js';
import { clearBotSearches, startBotPlayer } from '../../../src/services/bot-player.service.js';
import { waitForGameSaves } from '../../../src/services/game-manager.js';
import { gameManager, getGameView } from '../../../src/services/game-manager.js';
import { getPlayerStats } from '../../../src/services/game-records.service.js';
import { clearSavedGames, savedGames } from '../../support/memory-repositories.js';
import { fakeSpawner, type FakeEngineProcess } from '../../support/fake-engine-process.js';

/** The saved row of this game. */
const savedRow = (gameId: string) => savedGames().find((saved) => saved.game.id === gameId)?.game;

jest.setTimeout(15_000);

const LIMITS = { eloRange: { min: 1320, max: 3190 }, maxMovetimeMs: 1_500 };
// Level 1's settings without its deliberate mistakes: the simulated engine's moves are played.
const { mistakeChance: _mistakes, ...LEVEL_1 } = resolveBotStrength({ level: 1 }, LIMITS);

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

const errorCode = (promise: Promise<unknown>) =>
  promise.then(
    () => 'no error',
    (error: { code?: string; details?: unknown }) => ({
      code: error.code,
      details: error.details,
    }),
  );

let engine: FakeEngine;
let stopBotPlayer: () => void;
let stopBotHints: () => void;

function useEngine(next: Engine): void {
  setEngine(next);
}

beforeEach(() => {
  gameManager.clear();
  clearBotSearches();
  clearBotHints();
  clearSavedGames();
  engine = new FakeEngine();
  useEngine(engine);
  stopBotPlayer = startBotPlayer();
  stopBotHints = startBotHints();
});

afterEach(() => {
  stopBotHints();
  stopBotPlayer();
  gameManager.clear();
  setEngine(undefined);
});

/** The player is White; the bot (Black) has answered e4. Now it's the player's move. */
async function gameOnPlayersMove(): Promise<{ game: Game; player: Player }> {
  const player = newPlayer();
  const game = gameManager.createBotGame(player, 'white', LEVEL_1, null);
  gameManager.makeMove(game.gameId, player.playerId, { from: 'e2', to: 'e4' });
  await eventually(() => game.moves.length === 2);
  return { game, player };
}

describe('requestHint', () => {
  it("answers the engine's best move for the player, full strength, at BOT_HINT_MOVETIME_MS", async () => {
    const { game, player } = await gameOnPlayersMove();
    const before = engine.requests.length;

    const hint = await requestHint(game.gameId, player.playerId);

    // The fake engine's answer: the first legal move for White here.
    expect(hint).toEqual({ from: expect.any(String), to: expect.any(String), hintsLeft: 2 });
    const search = engine.requests[before]!;
    expect(search).toMatchObject({
      priority: 'hint',
      movetimeMs: env.BOT_HINT_MOVETIME_MS,
      gameId: game.gameId,
      moves: game.moves.map((move) => `${move.from}${move.to}`),
    });
    expect(search.strength).toBeUndefined(); // no Skill Level or Elo limit
    expect(search.depth).toBeUndefined();
  });

  it('counts the hint: the view says hintsUsed 1, hintsLeft 2 and Assisted; the ply is kept', async () => {
    const { game, player } = await gameOnPlayersMove();

    await requestHint(game.gameId, player.playerId);

    expect(game.hintsUsed).toBe(1);
    expect(game.hintPlies).toEqual([2]);
    expect(getGameView(game)).toMatchObject({ hintsUsed: 1, hintsLeft: 2, assisted: true });
  });

  it('a game between people: hintsUsed 0, hintsLeft null, and a hint is refused (NOT_A_BOT_GAME)', async () => {
    const alice = newPlayer();
    const bob = newPlayer();
    const game = gameManager.createGame(alice, 'white');
    gameManager.joinAsPlayer(game.gameId, bob);

    expect(getGameView(game)).toMatchObject({ hintsUsed: 0, hintsLeft: null, assisted: false });
    expect(await errorCode(requestHint(game.gameId, alice.playerId))).toMatchObject({
      code: 'NOT_A_BOT_GAME',
    });
  });

  it('a new bot game: hintsUsed 0, hintsLeft 3, not Assisted', () => {
    const game = gameManager.createBotGame(newPlayer(), 'white', LEVEL_1, null);
    expect(getGameView(game)).toMatchObject({ hintsUsed: 0, hintsLeft: 3, assisted: false });
  });

  it('3 hints, then HINT_LIMIT_REACHED; the 4th asks the engine nothing', async () => {
    const { game, player } = await gameOnPlayersMove();
    const answers: number[] = [];
    for (let i = 0; i < 3; i++) {
      const hint = await requestHint(game.gameId, player.playerId);
      answers.push(hint.hintsLeft);
      // Play the hinted move, so each hint is at a new ply; the bot answers.
      const ply = game.moves.length;
      gameManager.makeMove(game.gameId, player.playerId, hint);
      await eventually(() => game.moves.length === ply + 2);
    }
    expect(answers).toEqual([2, 1, 0]);
    const searches = engine.requests.length;
    expect(game.status).toBe('active');

    expect(await errorCode(requestHint(game.gameId, player.playerId))).toMatchObject({
      code: 'HINT_LIMIT_REACHED',
    });
    expect(engine.requests.length).toBe(searches);
    expect(game.hintPlies).toEqual([2, 4, 6]);
    expect(getGameView(game).hintsLeft).toBe(0);
  });

  it("on the bot's move: HINT_NOT_AVAILABLE, not retryable, nothing counted", async () => {
    const player = newPlayer();
    const game = gameManager.createBotGame(player, 'white', LEVEL_1, null);
    engine = new FakeEngine({ delayMs: 300 }); // the bot thinks a while
    useEngine(engine);
    gameManager.makeMove(game.gameId, player.playerId, { from: 'e2', to: 'e4' });

    expect(await errorCode(requestHint(game.gameId, player.playerId))).toEqual({
      code: 'HINT_NOT_AVAILABLE',
      details: { retryable: false },
    });
    expect(game.hintsUsed).toBe(0);
  });

  it('one at a time: a second request while one is searching → HINT_NOT_AVAILABLE (retryable)', async () => {
    const { game, player } = await gameOnPlayersMove();
    engine = new FakeEngine({ delayMs: 200 });
    useEngine(engine);

    const first = requestHint(game.gameId, player.playerId);
    expect(await errorCode(requestHint(game.gameId, player.playerId))).toEqual({
      code: 'HINT_NOT_AVAILABLE',
      details: { retryable: true },
    });
    await expect(first).resolves.toMatchObject({ hintsLeft: 2 });
    expect(game.hintsUsed).toBe(1);
  });

  it('the player moves while the hint is searching: it is aborted, dropped and not counted', async () => {
    const { game, player } = await gameOnPlayersMove();
    engine = new FakeEngine({ delayMs: 2_000 });
    useEngine(engine);
    const hint = requestHint(game.gameId, player.playerId);
    await eventually(() => engine.requests.length > 0);
    const search = engine.requests.at(-1)!;

    gameManager.makeMove(game.gameId, player.playerId, { from: 'd2', to: 'd4' });

    expect(await errorCode(hint)).toEqual({
      code: 'HINT_NOT_AVAILABLE',
      details: { retryable: true },
    });
    expect(search.signal?.aborted).toBe(true); // the engine stopped at once
    expect(game.hintsUsed).toBe(0);
    expect(game.hintPlies).toEqual([]);
  });

  it('a takeback while the hint is searching: dropped and not counted', async () => {
    const { game, player } = await gameOnPlayersMove();
    engine = new FakeEngine({ delayMs: 2_000 });
    useEngine(engine);
    const hint = requestHint(game.gameId, player.playerId);
    await eventually(() => engine.requests.length > 0);

    gameManager.takeback(game.gameId, player.playerId);

    expect(await errorCode(hint)).toMatchObject({ code: 'HINT_NOT_AVAILABLE' });
    expect(game.hintsUsed).toBe(0);
    expect(getGameView(game).hintsLeft).toBe(3);
    // The takeback still makes it Assisted (#94); the hint added nothing.
    expect(getGameView(game).assisted).toBe(true);
  });

  it('the game ends while the hint is searching: dropped, not counted, nothing left running', async () => {
    const { game, player } = await gameOnPlayersMove();
    engine = new FakeEngine({ delayMs: 2_000 });
    useEngine(engine);
    const hint = requestHint(game.gameId, player.playerId);
    await eventually(() => getPendingHints() === 1);
    expect(game.bot!.hintSearch).toMatchObject({ token: expect.any(String) }); // on the game (#234)

    gameManager.resign(game.gameId, player.playerId);

    expect(await errorCode(hint)).toMatchObject({ code: 'HINT_NOT_AVAILABLE' });
    expect(getPendingHints()).toBe(0);
    expect(game.bot!.hintSearch).toBeUndefined();
    expect(game.hintsUsed).toBe(0);
  });

  it('an engine failure does not use a hint: retryable, and the next request works', async () => {
    const { game, player } = await gameOnPlayersMove();
    engine.failNext('crash');

    expect(await errorCode(requestHint(game.gameId, player.playerId))).toEqual({
      code: 'HINT_NOT_AVAILABLE',
      details: { retryable: true },
    });
    expect(game.hintsUsed).toBe(0);

    await expect(requestHint(game.gameId, player.playerId)).resolves.toMatchObject({
      hintsLeft: 2,
    });
  });

  it('a full queue (ENGINE_BUSY) does not use a hint and is retryable', async () => {
    const { game, player } = await gameOnPlayersMove();
    const busy: Engine = {
      bestMove: () => Promise.reject(new EngineBusyError()),
      evaluate: (...args) => engine.evaluate(...args),
      status: () => engine.status(),
      warmUp: () => engine.warmUp(),
      stop: () => engine.stop(),
    };
    useEngine(busy);

    expect(await errorCode(requestHint(game.gameId, player.playerId))).toEqual({
      code: 'HINT_NOT_AVAILABLE',
      details: { retryable: true },
    });
    expect(game.hintsUsed).toBe(0);
  });

  it('an unavailable engine: HINT_NOT_AVAILABLE, not retryable', async () => {
    const { game, player } = await gameOnPlayersMove();
    await engine.stop(); // a stopped engine answers "unavailable"

    expect(await errorCode(requestHint(game.gameId, player.playerId))).toEqual({
      code: 'HINT_NOT_AVAILABLE',
      details: { retryable: false },
    });
  });

  it("the player's clock keeps running while the hint searches", async () => {
    const { game, player } = await gameOnPlayersMove();
    engine = new FakeEngine({ delayMs: 150 });
    useEngine(engine);
    expect(game.clock.running).toBe('white');
    const before = getRemainingMs(game.clock, 'white', Date.now());

    await requestHint(game.gameId, player.playerId);

    expect(game.clock.running).toBe('white');
    expect(getRemainingMs(game.clock, 'white', Date.now())).toBeLessThanOrEqual(before - 100);
  });

  // A finished game has left memory (GitHub issue #177): GAME_NOT_FOUND.
  it('refused after the end (GAME_OVER while saved, then GAME_NOT_FOUND, #221) and for someone not in the game (GAME_NOT_FOUND, #188)', async () => {
    const { game, player } = await gameOnPlayersMove();
    expect(await errorCode(requestHint(game.gameId, newPlayer().playerId))).toMatchObject({
      code: 'GAME_NOT_FOUND',
    });
    gameManager.resign(game.gameId, player.playerId);
    expect(await errorCode(requestHint(game.gameId, player.playerId))).toMatchObject({
      code: 'GAME_OVER',
    });
    await waitForGameSaves();
    expect(await errorCode(requestHint(game.gameId, player.playerId))).toMatchObject({
      code: 'GAME_NOT_FOUND',
    });
  });
});

describe('the saved game', () => {
  it('has hints_used and hint_plies, is Assisted, and is not counted in the record', async () => {
    const { game, player } = await gameOnPlayersMove();
    await requestHint(game.gameId, player.playerId);
    gameManager.makeMove(game.gameId, player.playerId, { from: 'd2', to: 'd4' });
    await eventually(() => game.moves.length === 4);
    await requestHint(game.gameId, player.playerId);

    gameManager.resign(game.gameId, player.playerId);
    await waitForGameSaves();

    expect(savedRow(game.gameId)).toMatchObject({
      hintsUsed: 2,
      hintPlies: [2, 4],
      assisted: true,
      takebackCount: 0,
    });
    const stats = await getPlayerStats(player, 'bot');
    expect(stats.played).toBe(0); // an assisted loss isn't counted
  });
});

describe('the queue (a real pool on simulated processes)', () => {
  it('a bot move that arrives while a hint is searching goes before the hint waiting', async () => {
    // One process. While `auto`, every search is answered at once with e7e5 (the bot's reply
    // as Black); then searches are held, and the test answers them one by one.
    let auto = true;
    const held: FakeEngineProcess[] = [];
    /** The position of every search, in the order the engine received them. */
    const searched: string[] = [];
    const spawner = fakeSpawner({
      onGo: (process) => {
        const position = [...process.commands].reverse().find((c) => c.startsWith('position'))!;
        searched.push(position.replace(/^.* moves ?/, '') || 'start');
        if (auto) process.send('info depth 5 score cp 0 pv e7e5', 'bestmove e7e5');
        else held.push(process);
      },
    });
    const pool = new EnginePool({
      size: 1,
      queueTimeoutMs: 5_000,
      maxMovetimeMs: 1_500,
      hashMb: 16,
      spawn: spawner.spawn,
    });
    useEngine(pool);
    const release = (move: string) =>
      held.shift()!.send(`info depth 5 score cp 0 pv ${move}`, `bestmove ${move}`);

    // Games A and B: the player (White) has played, the bot answered e5: their move again.
    const a = newPlayer();
    const b = newPlayer();
    const c = newPlayer();
    const gameA = gameManager.createBotGame(a, 'white', LEVEL_1, null);
    const gameB = gameManager.createBotGame(b, 'white', LEVEL_1, null);
    gameManager.makeMove(gameA.gameId, a.playerId, { from: 'e2', to: 'e4' });
    gameManager.makeMove(gameB.gameId, b.playerId, { from: 'd2', to: 'd4' });
    await eventually(() => gameA.moves.length === 2 && gameB.moves.length === 2);
    auto = false;
    searched.length = 0;

    const hintA = requestHint(gameA.gameId, a.playerId); // takes the process
    await eventually(() => held.length === 1);
    const hintB = requestHint(gameB.gameId, b.playerId); // waits
    const gameC = gameManager.createBotGame(c, 'white', LEVEL_1, null);
    gameManager.makeMove(gameC.gameId, c.playerId, { from: 'g1', to: 'f3' }); // the bot's move in C: waits
    await eventually(() => pool.status().queued === 2);

    release('g1f3'); // hint A's answer
    await eventually(() => held.length === 1);
    release('e7e5'); // the next search: must be the bot's move in C
    await eventually(() => held.length === 1);
    release('g1f3'); // then hint B

    await expect(hintA).resolves.toMatchObject({ from: 'g1', to: 'f3' });
    await expect(hintB).resolves.toMatchObject({ from: 'g1', to: 'f3' });
    await eventually(() => gameC.moves.length === 2);
    expect(searched).toEqual(['e2e4 e7e5', 'g1f3', 'd2d4 e7e5']);
    await pool.stop();
  });
});
