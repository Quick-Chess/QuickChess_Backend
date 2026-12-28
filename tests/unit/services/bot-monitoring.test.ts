/**
 * Bot monitoring (GitHub issue #95): the live numbers for GET /admin/live (`bots`): the engine,
 * the bot games of the last 24 hours (#234: the saved games plus the ones being
 * played), and the bot move logs (one info line per move, a warning on a long queue wait). With the
 * FakeEngine and the memory repositories.
 */
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { env } from '../../../src/config/env.js';
import {
  FakeEngine,
  resolveBotStrength,
  setEngine,
  type Engine,
} from '../../../src/engine/index.js';
import type { Player } from '../../../src/game/types.js';
import { setLogListener, type LogDetails } from '../../../src/lib/logger/index.js';
import {
  GAMES_WINDOW_MS,
  readBotLiveStats,
  SLOW_QUEUE_WAIT_MS,
} from '../../../src/services/bot-monitoring.js';
import { clearBotSearches, startBotPlayer } from '../../../src/services/bot-player.service.js';
import { gameManager, waitForGameSaves } from '../../../src/services/game-manager.js';
import {
  clearSavedGames,
  memoryGamesRepository,
  savedGames,
} from '../../support/memory-repositories.js';

jest.setTimeout(15_000);

const LIMITS = { eloRange: { min: 1320, max: 3190 }, maxMovetimeMs: 1_500 };
const LEVEL_1 = resolveBotStrength({ level: 1 }, LIMITS);
const LEVEL_3 = resolveBotStrength({ level: 3 }, LIMITS);
const CUSTOM = resolveBotStrength({ elo: 1500 }, LIMITS);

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

let engine: FakeEngine;

beforeEach(() => {
  gameManager.clear();
  clearBotSearches();
  clearSavedGames();
  engine = new FakeEngine();
  setEngine(engine);
});

afterEach(() => {
  setLogListener(undefined);
  gameManager.clear();
  setEngine(undefined);
});

describe('bot games of the last 24 hours (#234: saved games + the ones being played)', () => {
  it('a game being played is counted once, by level and character', async () => {
    const first = gameManager.createBotGame(newPlayer(), 'white', LEVEL_1, null, 'pip');
    gameManager.makeMove(first.gameId, first.white!.playerId, { from: 'e2', to: 'e4' }); // more updates
    gameManager.createBotGame(newPlayer(), 'white', LEVEL_3, null, 'juno');
    gameManager.createBotGame(newPlayer(), 'white', CUSTOM, null);

    const { last24h } = await readBotLiveStats(0);
    expect(last24h).toEqual({
      started: 3,
      startedByLevel: { '1': 1, '3': 1, custom: 1 },
      startedByCharacter: { pip: 1, juno: 1, none: 1 },
      aborted: 0,
    });
  });

  it('finished games are read from the saved games: aborted ones counted, a resignation is not an abort', async () => {
    const failed = gameManager.createBotGame(newPlayer(), 'white', LEVEL_1, null, 'pip');
    gameManager.abortBotGame(failed.gameId, 'engine_failure');
    const idle = gameManager.createBotGame(newPlayer(), 'white', LEVEL_1, null);
    gameManager.abortBotGame(idle.gameId, 'no_first_move');
    const resigned = gameManager.createBotGame(newPlayer(), 'white', LEVEL_3, null);
    gameManager.resign(resigned.gameId, resigned.white!.playerId);
    await waitForGameSaves();
    expect(savedGames()).toHaveLength(3);
    expect(gameManager.listBotGames()).toEqual([]); // nothing left in memory

    const { last24h } = await readBotLiveStats(0);
    expect(last24h).toEqual({
      started: 3,
      startedByLevel: { '1': 2, '3': 1 },
      startedByCharacter: { pip: 1, none: 2 },
      aborted: 2,
    });
  });

  it('they survive a restart: nothing about them is kept in memory', async () => {
    const game = gameManager.createBotGame(newPlayer(), 'white', LEVEL_1, null);
    gameManager.abortBotGame(game.gameId, 'engine_failure');
    await waitForGameSaves();
    gameManager.clear();

    expect((await readBotLiveStats(0)).last24h).toMatchObject({ started: 1, aborted: 1 });
  });

  it('games between people are not counted', async () => {
    const creator = newPlayer();
    const game = gameManager.createGame(creator, 'white');
    gameManager.joinAsPlayer(game.gameId, newPlayer());

    expect((await readBotLiveStats(0)).last24h.started).toBe(0);
  });

  it('an aborted game still being saved is counted once, from memory (#232 savedToDb)', async () => {
    let finishSave!: () => void;
    const insert = memoryGamesRepository.insertFinishedGame.bind(memoryGamesRepository);
    jest.spyOn(memoryGamesRepository, 'insertFinishedGame').mockImplementationOnce(
      (...args) =>
        new Promise((resolve, reject) => {
          finishSave = () => void insert(...args).then(resolve, reject);
        }),
    );
    const game = gameManager.createBotGame(newPlayer(), 'white', LEVEL_1, null);
    gameManager.abortBotGame(game.gameId, 'engine_failure');
    expect(game.savedToDb).toBe(false); // its save is held

    expect((await readBotLiveStats(0)).last24h).toMatchObject({ started: 1, aborted: 1 });

    finishSave();
    await waitForGameSaves();
    expect(savedGames()).toHaveLength(1);
    expect((await readBotLiveStats(0)).last24h).toMatchObject({ started: 1, aborted: 1 });
  });

  it('only the last 24 hours count', async () => {
    jest.useFakeTimers({
      now: Date.parse('2026-12-25T00:00:00Z'),
      doNotFake: ['setImmediate', 'nextTick', 'queueMicrotask'],
    });
    try {
      gameManager.createBotGame(newPlayer(), 'white', LEVEL_1, null);
      const old = gameManager.createBotGame(newPlayer(), 'white', LEVEL_1, null);
      gameManager.abortBotGame(old.gameId, 'engine_failure');
      await waitForGameSaves();

      expect((await readBotLiveStats(0)).last24h).toMatchObject({ started: 2, aborted: 1 });
      const dayLater = Date.now() + GAMES_WINDOW_MS + 1;
      expect((await readBotLiveStats(0, dayLater)).last24h).toEqual({
        started: 0,
        startedByLevel: {},
        startedByCharacter: {},
        aborted: 0,
      });
    } finally {
      jest.useRealTimers();
    }
  });
});

describe('the engine and the games now', () => {
  it('the engine’s state, version and processes; bot games against the limit', async () => {
    gameManager.createBotGame(newPlayer(), 'white', LEVEL_1, null);
    gameManager.createBotGame(newPlayer(), 'white', LEVEL_1, null);

    const stats = await readBotLiveStats(1);
    expect(stats.enabled).toBe(env.BOT_GAMES_ENABLED); // not switched in this file
    expect(stats.engine).toEqual({
      state: 'ready',
      reason: null,
      kind: 'fake',
      version: 'Fake engine',
      size: 1,
      started: 1,
      busy: 0,
      queued: 0,
      restartsLastMinute: 0,
      restartsLast24h: 0,
    });
    expect(stats.games).toEqual({ active: 2, maxBotGames: env.MAX_BOT_GAMES, searching: 1 });
  });

  it('an engine that can’t run: unavailable, with the reason', async () => {
    await engine.stop();
    expect((await readBotLiveStats(0)).engine).toMatchObject({
      state: 'unavailable',
      reason: 'stopped',
    });
  });
});

describe('the bot move logs', () => {
  let logs: LogDetails[];
  let stopBotPlayer: () => void;

  beforeEach(() => {
    logs = [];
    setLogListener((entry) => logs.push(entry.details));
    stopBotPlayer = startBotPlayer();
  });
  afterEach(() => stopBotPlayer());

  const searched = () => logs.filter((details) => details.message === 'bot move searched');
  const slow = () =>
    logs.filter((details) => details.message === 'bot move waited long for an engine');

  it('one info line per bot move: strength, queue wait, search, depth; never the position', async () => {
    const game = gameManager.createBotGame(newPlayer(), 'black', LEVEL_1, null, 'pip'); // the bot is White
    await eventually(() => game.moves.length === 1);

    expect(searched()).toHaveLength(1);
    const [line] = searched();
    expect(line).toMatchObject({
      level: 'info',
      service: 'bot-player',
      context: { gameId: game.gameId },
      data: {
        botLevel: 1,
        elo: LEVEL_1.elo,
        characterId: 'pip',
        queueWaitMs: 0,
        searchMs: 0,
        depth: 1,
        nodes: null, // the fake engine doesn't count nodes
      },
    });
    const keys = Object.keys(line!.data);
    for (const key of ['fen', 'moves', 'pv', 'uciMove', 'lines']) expect(keys).not.toContain(key);
    expect(slow()).toEqual([]);
  });

  it('a queue wait over 1 s is also a warning, with the queue length', async () => {
    const waiting: Engine = Object.assign(Object.create(engine) as Engine, {
      bestMove: async (request: Parameters<Engine['bestMove']>[0]) => ({
        ...(await engine.bestMove(request)),
        waitedMs: SLOW_QUEUE_WAIT_MS + 500,
      }),
    });
    setEngine(waiting);
    const game = gameManager.createBotGame(newPlayer(), 'black', LEVEL_1, null);
    await eventually(() => game.moves.length === 1);

    expect(slow()).toHaveLength(1);
    expect(slow()[0]).toMatchObject({
      level: 'warn',
      context: { gameId: game.gameId },
      data: { queueWaitMs: 1_500, queued: 0 },
    });
  });

  it('exactly 1 s is not a warning', async () => {
    const waiting: Engine = Object.assign(Object.create(engine) as Engine, {
      bestMove: async (request: Parameters<Engine['bestMove']>[0]) => ({
        ...(await engine.bestMove(request)),
        waitedMs: SLOW_QUEUE_WAIT_MS,
      }),
    });
    setEngine(waiting);
    const game = gameManager.createBotGame(newPlayer(), 'black', LEVEL_1, null);
    await eventually(() => game.moves.length === 1);

    expect(searched()).toHaveLength(1);
    expect(slow()).toEqual([]);
  });
});
