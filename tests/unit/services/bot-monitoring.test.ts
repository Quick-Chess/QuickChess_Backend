/**
 * Bot monitoring (GitHub issue #95): the live numbers for GET /admin/live (`bots`), counted from
 * the game events and the bot's moves, and the bot move logs (one info line per move, a warning
 * on a long queue wait). With the FakeEngine; no database.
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
  clearBotMonitoring,
  GAMES_WINDOW_MS,
  MOVES_WINDOW_MS,
  readBotLiveStats,
  recordBotMove,
  SLOW_QUEUE_WAIT_MS,
  startBotMonitoring,
} from '../../../src/services/bot-monitoring.js';
import { clearBotSearches, startBotPlayer } from '../../../src/services/bot-player.service.js';
import { gameManager } from '../../../src/services/game-manager.js';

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
let stopMonitoring: () => void;

beforeEach(() => {
  gameManager.clear();
  clearBotSearches();
  clearBotMonitoring();
  engine = new FakeEngine();
  setEngine(engine);
  stopMonitoring = startBotMonitoring();
});

afterEach(() => {
  stopMonitoring();
  setLogListener(undefined);
  gameManager.clear();
  clearBotMonitoring();
  setEngine(undefined);
});

describe('the bot moves of the last 5 minutes', () => {
  it('none: zero moves, no average or p95', () => {
    expect(readBotLiveStats(0).last5m).toEqual({
      moves: 0,
      queueWait: { averageMs: null, p95Ms: null },
      search: { averageMs: null, p95Ms: null },
    });
  });

  it('average and p95 of the queue wait and the search time', () => {
    const now = 1_000_000;
    for (let i = 1; i <= 20; i++) recordBotMove({ waitedMs: i * 10, searchMs: 100 }, now);

    const { last5m } = readBotLiveStats(0, now);
    expect(last5m.moves).toBe(20);
    expect(last5m.queueWait.averageMs).toBe(105); // 10 … 200
    expect(last5m.queueWait.p95Ms).toBeGreaterThanOrEqual(190);
    expect(last5m.queueWait.p95Ms).toBeLessThanOrEqual(200);
    expect(last5m.search).toEqual({ averageMs: 100, p95Ms: 100 });
  });

  it('moves older than 5 minutes are left out (and forgotten)', () => {
    const now = 10_000_000;
    recordBotMove({ waitedMs: 5_000, searchMs: 900 }, now - MOVES_WINDOW_MS - 1);
    recordBotMove({ waitedMs: 20, searchMs: 300 }, now - 1_000);

    const { last5m } = readBotLiveStats(0, now);
    expect(last5m.moves).toBe(1);
    expect(last5m.queueWait.averageMs).toBe(20);
  });
});

describe('bot games started and aborted', () => {
  it('each bot game is counted once when it starts, by level and character', () => {
    const first = gameManager.createBotGame(newPlayer(), 'white', LEVEL_1, null, 'pip');
    gameManager.makeMove(first.gameId, first.white!.playerId, { from: 'e2', to: 'e4' }); // more updates
    gameManager.createBotGame(newPlayer(), 'white', LEVEL_3, null, 'juno');
    gameManager.createBotGame(newPlayer(), 'white', CUSTOM, null);

    const { last24h } = readBotLiveStats(0);
    expect(last24h.started).toBe(3);
    expect(last24h.startedByLevel).toEqual({ '1': 1, '3': 1, custom: 1 });
    expect(last24h.startedByCharacter).toEqual({ pip: 1, juno: 1, none: 1 });
  });

  it('aborted games by cause; a game that ends normally is not an abort', () => {
    const failed = gameManager.createBotGame(newPlayer(), 'white', LEVEL_1, null);
    gameManager.abortBotGame(failed.gameId, 'engine_failure');
    const idle = gameManager.createBotGame(newPlayer(), 'white', LEVEL_1, null);
    gameManager.abortBotGame(idle.gameId, 'no_first_move');
    const resigned = gameManager.createBotGame(newPlayer(), 'white', LEVEL_1, null);
    gameManager.resign(resigned.gameId, resigned.white!.playerId);

    const { last24h } = readBotLiveStats(0);
    expect(last24h.started).toBe(3);
    expect(last24h.aborted).toBe(2);
    expect(last24h.abortedByCause).toEqual({ engine_failure: 1, no_first_move: 1 });
  });

  it('games between people are not counted', () => {
    const creator = newPlayer();
    const game = gameManager.createGame(creator, 'white');
    gameManager.joinAsPlayer(game.gameId, newPlayer());

    expect(readBotLiveStats(0).last24h.started).toBe(0);
  });

  it('only the last 24 hours count', () => {
    jest.useFakeTimers({ now: Date.parse('2026-12-25T00:00:00Z') });
    try {
      gameManager.createBotGame(newPlayer(), 'white', LEVEL_1, null);
      const old = gameManager.createBotGame(newPlayer(), 'white', LEVEL_1, null);
      gameManager.abortBotGame(old.gameId, 'engine_failure');

      expect(readBotLiveStats(0).last24h).toMatchObject({ started: 2, aborted: 1 });
      const dayLater = Date.now() + GAMES_WINDOW_MS + 1;
      expect(readBotLiveStats(0, dayLater).last24h).toMatchObject({
        started: 0,
        aborted: 0,
        startedByLevel: {},
      });
    } finally {
      jest.useRealTimers();
    }
  });

  it('after stopping, new games are not counted', () => {
    stopMonitoring();
    gameManager.createBotGame(newPlayer(), 'white', LEVEL_1, null);
    expect(readBotLiveStats(0).last24h.started).toBe(0);
    stopMonitoring = startBotMonitoring();
  });
});

describe('the engine and the games now', () => {
  it('the engine’s state, version and processes; bot games against the limit', () => {
    gameManager.createBotGame(newPlayer(), 'white', LEVEL_1, null);
    gameManager.createBotGame(newPlayer(), 'white', LEVEL_1, null);

    const stats = readBotLiveStats(1);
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
    expect(readBotLiveStats(0).engine).toMatchObject({ state: 'unavailable', reason: 'stopped' });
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
    // And the move counts in the live numbers.
    expect(readBotLiveStats(0).last5m.moves).toBe(1);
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
    expect(readBotLiveStats(0).last5m.queueWait.averageMs).toBe(1_500);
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
