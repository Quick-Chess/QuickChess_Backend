/**
 * The bot's move loop (GitHub issue #60), with the FakeEngine: the bot moves first as White,
 * replies after the player's move (no sooner than 400 ms), promotes, mates, and never applies an
 * answer that arrives after the game ended or the position changed.
 */
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  chooseStyledMove,
  FakeEngine,
  fakeLineScript,
  findCharacter,
  hashSeed,
  resolveBotStrength,
  setEngine,
  type Engine,
  type SearchRequest,
} from '../../../src/engine/index.js';
import { BOT_PLAYER_ID, botMoveToken } from '../../../src/game/bot.js';
import { describeUciMoves, legalUciMoves } from '../../../src/game/chess-rules.js';
import { STARTING_FEN, type Game, type Player } from '../../../src/game/types.js';
import { emitGameUpdated } from '../../../src/services/game-events.js';
import {
  getPastGame,
  getPlayerStats,
  listPastGames,
} from '../../../src/services/game-records.service.js';
import {
  clearBotSearches,
  getPendingBotSearches,
  startBotPlayer,
  toMoveRequest,
  toUci,
} from '../../../src/services/bot-player.service.js';
import { setLogListener } from '../../../src/lib/logger/index.js';
import { gameManager, getGameView, waitForGameSaves } from '../../../src/services/game-manager.js';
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

function useEngine(replacement: Engine): void {
  setEngine(replacement);
}

beforeEach(() => {
  gameManager.clear();
  clearBotSearches();
  clearSavedGames();
  engine = new FakeEngine();
  useEngine(engine);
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
  setLogListener(undefined);
  gameManager.clear();
  setEngine(undefined);
});

describe('the bot plays its side', () => {
  it('as White it moves first, with the level’s limits, from the start position', async () => {
    const player = newPlayer();
    const game = gameManager.createBotGame(player, 'black', LEVEL_1, null);
    expect(game.white).toEqual({ playerId: BOT_PLAYER_ID, name: 'Stockfish · Level 1' });
    expect(game.status).toBe('active');

    await eventually(() => game.moves.length === 1);
    expect(game.moves[0]).toMatchObject({ color: 'white' });
    expect(game.turn).toBe('black');
    expect(engine.requests[0]).toMatchObject({
      fen: STARTING_FEN,
      moves: [],
      movetimeMs: 150,
      strength: { elo: 1320 },
      priority: 'move',
      gameId: game.gameId,
    } satisfies Partial<SearchRequest>);
    // The engine's name is recorded once known (saved with the game).
    expect(game.bot?.engine).toBe('Fake engine');
  });

  it('as Black it replies to the player’s move, no sooner than 400 ms after it', async () => {
    const player = newPlayer();
    const game = gameManager.createBotGame(player, 'white', LEVEL_1, 'Fake engine');
    await pause(50);
    expect(game.moves).toHaveLength(0); // the player is White: the bot waits

    const movedAt = Date.now();
    gameManager.makeMove(game.gameId, player.playerId, { from: 'e2', to: 'e4' });
    await eventually(() => game.moves.length === 2);
    expect(Date.now() - movedAt).toBeGreaterThanOrEqual(390); // timers may fire a little early
    expect(game.moves[1]).toMatchObject({ color: 'black' });
    expect(engine.requests[0]?.moves).toEqual(['e2e4']);
  });

  it('promotes (the bot’s line ends with h7g8q)', async () => {
    engine = new FakeEngine(fakeLineScript(['e2e4', 'e4f5', 'f5g6', 'g6h7', 'h7g8q']));
    useEngine(engine);
    const player = newPlayer();
    const game = gameManager.createBotGame(player, 'black', LEVEL_1, null);
    const replies = ['f7f5', 'g7g6', 'g8f6', 'f6g8'];
    for (const [index, reply] of replies.entries()) {
      await eventually(() => game.moves.length === index * 2 + 1);
      gameManager.makeMove(game.gameId, player.playerId, toMoveRequest(reply));
    }
    await eventually(() => game.moves.length === 9);
    expect(game.moves[8]).toMatchObject({ from: 'h7', to: 'g8', promotion: 'q', san: 'hxg8=Q' });
  });

  it('mates with BOT_FAKE_LINE (Fool’s mate), and the game is saved as a bot game', async () => {
    engine = new FakeEngine(fakeLineScript(['e7e5', 'd8h4']));
    useEngine(engine);
    const player = newPlayer();
    const game = gameManager.createBotGame(player, 'white', LEVEL_1, null);

    gameManager.makeMove(game.gameId, player.playerId, { from: 'f2', to: 'f3' });
    await eventually(() => game.moves.length === 2);
    gameManager.makeMove(game.gameId, player.playerId, { from: 'g2', to: 'g4' });
    await eventually(() => game.status === 'finished');

    expect(game.result).toEqual({ winner: 'black', reason: 'checkmate' });
    expect(game.moves.map((move) => move.san)).toEqual(['f3', 'e5', 'g4', 'Qh4#']);

    await waitForGameSaves();
    const [saved] = savedGames();
    expect(saved?.game).toMatchObject({
      whiteUserId: player.playerId,
      blackUserId: null, // the bot's side is not an account
      blackName: 'Stockfish · Level 1',
      botColor: 'black',
      botLevel: 1,
      botElo: 600,
      botMovetimeMs: 150,
      engineVersion: 'Fake engine',
      botCharacterId: null,
      takebackCount: 0,
      hintsUsed: 0,
      hintPlies: [],
      assisted: false,
      endReason: 'checkmate',
      winner: 'black',
    });

    // The player's history: a loss against the bot.
    const bot = {
      color: 'black',
      name: 'Stockfish · Level 1',
      level: 1,
      elo: 600,
      characterId: null,
    };
    const page = await listPastGames(player, { result: 'all', page: 1 });
    expect(page.games[0]).toMatchObject({ outcome: 'loss', bot, takebacks: 0 });
    const replay = await getPastGame(player, game.gameId);
    expect(replay).toMatchObject({ bot, takebacks: 0, outcome: 'loss' });
    expect(replay.moves.map(toUci)).toEqual(['f2f3', 'e7e5', 'g2g4', 'd8h4']);
    expect(await getPlayerStats(player, 'bot')).toEqual({
      played: 1,
      wins: 0,
      losses: 1,
      draws: 0,
    });
    expect(await getPlayerStats(player)).toEqual({ played: 0, wins: 0, losses: 0, draws: 0 }); // against people
  });
});

describe('answers that no longer fit are never applied', () => {
  it('a late answer after the player resigned is dropped, and the search aborted', async () => {
    engine = new FakeEngine({ delayMs: 200 });
    useEngine(engine);
    const player = newPlayer();
    const game = gameManager.createBotGame(player, 'black', LEVEL_1, null);
    await eventually(() => engine.requests.length === 1);

    gameManager.resign(game.gameId, player.playerId);
    expect(engine.requests[0]?.signal?.aborted).toBe(true);
    await pause(700);
    expect(game.moves).toHaveLength(0);
    expect(game.result).toEqual({ winner: 'white', reason: 'resignation' });
    expect(failures).toEqual([]);
    expect(getPendingBotSearches()).toBe(0);
  });

  it('a takeback (new move token) cancels the search; only the new position’s answer is played', async () => {
    engine = new FakeEngine({ delayMs: 150 });
    useEngine(engine);
    const game = gameManager.createBotGame(newPlayer(), 'black', LEVEL_1, null);
    await eventually(() => engine.requests.length === 1);

    game.takebacks += 1; // what a takeback does (#94), as far as the token is concerned
    emitGameUpdated(game);

    expect(engine.requests[0]?.signal?.aborted).toBe(true);
    await eventually(() => game.moves.length === 1);
    await pause(600);
    expect(game.moves).toHaveLength(1);
    expect(engine.requests).toHaveLength(2);
  });

  it('the answer is checked again right before it is played, even without an update', async () => {
    const game = gameManager.createBotGame(newPlayer(), 'black', LEVEL_1, null);
    await eventually(() => engine.requests.length === 1); // answered at once; now the 400 ms pace
    game.takebacks += 1; // changed without telling anyone
    await pause(600);
    expect(game.moves).toHaveLength(0);
    expect(failures).toEqual([]);
    expect(getPendingBotSearches()).toBe(0);
  });

  it('at most one search per game, however many updates arrive', async () => {
    engine = new FakeEngine({ delayMs: 100 });
    useEngine(engine);
    const game = gameManager.createBotGame(newPlayer(), 'black', LEVEL_1, null);
    emitGameUpdated(game);
    emitGameUpdated(game);
    emitGameUpdated(game);
    expect(getPendingBotSearches()).toBe(1);
    await eventually(() => game.moves.length === 1);
    expect(engine.requests).toHaveLength(1);
  });

  it('stopping the loop (shutdown) aborts searches under way', async () => {
    engine = new FakeEngine({ delayMs: 200 });
    useEngine(engine);
    const game = gameManager.createBotGame(newPlayer(), 'black', LEVEL_1, null);
    await eventually(() => engine.requests.length === 1);
    stopBotPlayer();
    expect(engine.requests[0]?.signal?.aborted).toBe(true);
    await pause(700);
    expect(game.moves).toHaveLength(0);
  });
});

describe('engine failures (#61): one retry, then the game is aborted', () => {
  const aborted = { winner: null, reason: 'aborted', abortedBecause: 'engine_failure' };

  it('an illegal engine move is a failure: retried once, then the game is aborted', async () => {
    let asked = 0;
    const illegal: Engine = {
      bestMove: async () => {
        asked += 1;
        return { uciMove: 'e2e5', lines: [], searchMs: 1, waitedMs: 0 };
      },
      scripted: true, // its illegal move is played as given, never swapped for a mistake
      evaluate: async () => ({}),
      status: () => engine.status(),
      warmUp: () => engine.warmUp(),
      stop: async () => {},
    };
    useEngine(illegal);
    const game = gameManager.createBotGame(newPlayer(), 'black', LEVEL_1, null);
    await eventually(() => game.status === 'finished');
    expect(failures).toEqual([
      {
        gameId: game.gameId,
        code: 'ILLEGAL_MOVE',
        message: 'the engine answered an illegal move: e2e5',
      },
      {
        gameId: game.gameId,
        code: 'ILLEGAL_MOVE',
        message: 'the engine answered an illegal move: e2e5',
      },
    ]);
    expect(asked).toBe(2);
    expect(game.moves).toHaveLength(0);
    expect(game.result).toEqual(aborted);
    expect(getGameView(game).result).toEqual(aborted); // the page says why
  });

  it('an error that isn’t an engine error is reported as ENGINE_FAILED', async () => {
    useEngine({
      bestMove: () => Promise.reject(new Error('boom')),
      evaluate: async () => ({}),
      status: () => engine.status(),
      warmUp: () => engine.warmUp(),
      stop: async () => {},
    });
    const game = gameManager.createBotGame(newPlayer(), 'black', LEVEL_1, null);
    await eventually(() => game.status === 'finished');
    expect(failures[0]).toEqual({ gameId: game.gameId, code: 'ENGINE_FAILED', message: 'boom' });
    expect(game.result).toEqual(aborted);
  });

  it('a move that loses the race with the bot’s clock is not played, and is no failure', async () => {
    // The answer comes after the bot's 10 ms are gone (in time trouble there is no pace wait).
    engine = new FakeEngine({ delayMs: 50 });
    useEngine(engine);
    const player = newPlayer();
    const game = gameManager.createBotGame(player, 'white', LEVEL_1, null);
    gameManager.makeMove(game.gameId, player.playerId, { from: 'e2', to: 'e4' });
    // The bot's time runs out while it thinks (its game timer was set for the old time).
    game.clock.blackMs = 10;
    await eventually(() => game.status === 'finished');
    expect(game.result).toEqual({ winner: 'white', reason: 'timeout' });
    expect(game.moves).toHaveLength(1);
    await pause(50);
    expect(failures).toEqual([]);
  });

  it('one crash: the retry plays the move, and the game goes on', async () => {
    engine.failNext('crash');
    const game = gameManager.createBotGame(newPlayer(), 'black', LEVEL_1, null);
    await eventually(() => game.moves.length === 1);
    expect(failures).toEqual([
      expect.objectContaining({ gameId: game.gameId, code: 'ENGINE_FAILED' }),
    ]);
    expect(engine.requests).toHaveLength(2);
    expect(game.status).toBe('active');
  });

  it('the retry is per move: a crash on a later move gets its own retry', async () => {
    const player = newPlayer();
    engine.failNext('crash');
    const game = gameManager.createBotGame(player, 'black', LEVEL_1, null);
    await eventually(() => game.moves.length === 1);
    engine.failNext('crash'); // before the move: the move starts the bot's search
    gameManager.makeMove(game.gameId, player.playerId, toMoveRequest('e7e5'));
    await eventually(() => game.moves.length === 3);
    expect(failures).toHaveLength(2);
    expect(game.status).toBe('active');
  });

  it('two crashes on the same move: aborted, saved as aborted with no winner', async () => {
    const crashing = new FakeEngine();
    const failTwice: Engine = {
      bestMove: (request) => {
        crashing.failNext('crash');
        return crashing.bestMove(request);
      },
      evaluate: (...args) => crashing.evaluate(...args),
      status: () => crashing.status(),
      warmUp: () => engine.warmUp(),
      stop: () => crashing.stop(),
    };
    useEngine(failTwice);
    const player = newPlayer();
    const game = gameManager.createBotGame(player, 'white', LEVEL_1, null);
    gameManager.makeMove(game.gameId, player.playerId, { from: 'e2', to: 'e4' });
    await eventually(() => game.status === 'finished');
    expect(game.result).toEqual(aborted);
    expect(crashing.requests).toHaveLength(2);
    await waitForGameSaves();
    expect(savedGames()[0]?.game).toMatchObject({
      endReason: 'aborted',
      winner: null,
      moveCount: 1,
    });
  });
});

describe('the bot seat', () => {
  it('is always present: no disconnect countdown for it', () => {
    const player = newPlayer();
    const game = gameManager.createBotGame(player, 'white', LEVEL_1, null);
    expect(gameManager.updatePresence(game, { white: true, black: false })).toBe(false);
    expect(game.disconnectDeadline).toEqual({ white: null, black: null });
    // The player still gets theirs.
    expect(gameManager.updatePresence(game, { white: false, black: false })).toBe(true);
    expect(game.disconnectDeadline.white).not.toBeNull();
    expect(game.disconnectDeadline.black).toBeNull();
  });

  it('browsers see the bot’s side, name and strength, never its player id or engine details', () => {
    const player = newPlayer();
    const strength = resolveBotStrength({ elo: 1800, thinkMs: 500 }, LIMITS);
    const game: Game = gameManager.createBotGame(player, 'white', strength, 'Stockfish 17');
    const view = getGameView(game);
    expect(view.bot).toEqual({
      color: 'black',
      name: 'Stockfish · 1800',
      level: null,
      elo: 1800,
      characterId: null,
    });
    expect(view.takebacks).toBe(0);
    expect(view.black).toEqual({ name: 'Stockfish · 1800' });
    const sent = JSON.stringify(view);
    expect(sent).not.toContain(BOT_PLAYER_ID);
    expect(sent).not.toContain('Stockfish 17');
    expect(sent).not.toContain('thinkMs');

    expect(gameManager.getCurrentGameSummary(player.playerId)).toMatchObject({
      opponent: { name: 'Stockfish · 1800' },
      bot: view.bot,
      takebacks: 0,
    });
  });

  it('a game between two people has no bot', async () => {
    const game = gameManager.createGame(newPlayer(), 'white');
    gameManager.joinAsPlayer(game.gameId, newPlayer());
    expect(getGameView(game)).toMatchObject({ bot: null, takebacks: 0 });
    await pause(50);
    expect(engine.requests).toHaveLength(0);
  });
});

describe('display names', () => {
  it('a level, a custom Elo', async () => {
    const { botDisplayName } = await import('../../../src/game/bot.js');
    expect(botDisplayName(resolveBotStrength({ level: 8 }, LIMITS))).toBe('Stockfish · Level 8');
    expect(botDisplayName(resolveBotStrength({ elo: 2500 }, LIMITS))).toBe('Stockfish · 2500');
  });
});

describe('UCI conversions', () => {
  it('to and from move requests, with promotion', () => {
    expect(toMoveRequest('e2e4')).toEqual({ from: 'e2', to: 'e4' });
    expect(toMoveRequest('e7e8n')).toEqual({ from: 'e7', to: 'e8', promotion: 'n' });
    expect(toUci({ from: 'e7', to: 'e8', promotion: 'q' })).toBe('e7e8q');
    expect(toUci({ from: 'g1', to: 'f3' })).toBe('g1f3');
  });
});

describe('characters play with their style (GitHub issue #141)', () => {
  /** Three opening moves for White, all within 10 cp: the anchor (the engine's choice) is a2a3. */
  const OPENING_LINES = [
    { uciMove: 'a2a3', evalCp: 0 },
    { uciMove: 'b1c3', evalCp: 10 },
    { uciMove: 'g1f3', evalCp: 5 },
  ];

  it('a styled character (Pip, level 1) asks for 4 lines and plays its style’s pick, the same for the same game', async () => {
    engine = new FakeEngine({ lines: () => OPENING_LINES });
    useEngine(engine);
    const game = gameManager.createBotGame(newPlayer(), 'black', LEVEL_1, null, 'pip');
    expect(game.white?.name).toBe('Pip · Level 1');

    await eventually(() => game.moves.length === 1);
    expect(engine.requests[0]).toMatchObject({ multiPv: 4, strength: { elo: 1320 } });

    const pip = findCharacter('pip')!;
    const expected = chooseStyledMove({
      anchor: 'a2a3',
      lines: OPENING_LINES.map((line, index) => ({
        ...line,
        rank: index + 1,
        pv: [line.uciMove],
        depth: 1,
      })),
      style: pip.style,
      toleranceCp: pip.toleranceCp,
      describe: (candidates) => describeUciMoves(STARTING_FEN, [], candidates),
      seed: hashSeed(`${game.gameId}:0:0`),
    });
    expect(toUci(game.moves[0]!)).toBe(expected);
    expect(['a2a3', 'b1c3', 'g1f3']).toContain(expected);
  });

  it('over many games a styled character plays more than one of the close moves', async () => {
    engine = new FakeEngine({ lines: () => OPENING_LINES });
    useEngine(engine);
    const firstMoves = new Set<string>();
    for (let i = 0; i < 20; i++) {
      const game = gameManager.createBotGame(newPlayer(), 'black', LEVEL_1, null, 'pip');
      await eventually(() => game.moves.length === 1);
      firstMoves.add(toUci(game.moves[0]!));
      gameManager.resign(game.gameId, game.black!.playerId);
    }
    expect(firstMoves.size).toBeGreaterThan(1);
    for (const move of firstMoves) expect(['a2a3', 'b1c3', 'g1f3']).toContain(move);
  });

  // Each bot move waits the human pace (400 ms), so these use few games: a chance of 1 makes
  // every move a mistake (level 1's own chance is in strength.test.ts).
  const ALWAYS_WRONG = { ...LEVEL_1, mistakeChance: 1 };
  const ON_LINE = ['a2a3', 'b1c3', 'g1f3'];

  it('deliberate mistakes (#148): with a real engine, a legal move outside the engine’s lines', async () => {
    engine = new FakeEngine({ lines: () => OPENING_LINES, scripted: false });
    useEngine(engine);
    const played: string[] = [];
    for (let i = 0; i < 5; i++) {
      const game = gameManager.createBotGame(newPlayer(), 'black', ALWAYS_WRONG, null);
      await eventually(() => game.moves.length === 1);
      played.push(toUci(game.moves[0]!));
      gameManager.resign(game.gameId, game.black!.playerId);
    }
    for (const move of played) expect(legalUciMoves(STARTING_FEN, [])).toContain(move);
    expect(played.some((move) => !ON_LINE.includes(move))).toBe(true);
  });

  it('no deliberate mistakes at level 4, even with a real engine', async () => {
    engine = new FakeEngine({ lines: () => OPENING_LINES, scripted: false });
    useEngine(engine);
    const level4 = resolveBotStrength({ level: 4 }, LIMITS);
    for (let i = 0; i < 5; i++) {
      const game = gameManager.createBotGame(newPlayer(), 'black', level4, null);
      await eventually(() => game.moves.length === 1);
      expect(ON_LINE).toContain(toUci(game.moves[0]!));
      gameManager.resign(game.gameId, game.black!.playerId);
    }
  });

  it('a scripted engine (the tests’ fake) is never swapped for a mistake', async () => {
    engine = new FakeEngine({ lines: () => OPENING_LINES });
    useEngine(engine);
    for (let i = 0; i < 5; i++) {
      const game = gameManager.createBotGame(newPlayer(), 'black', ALWAYS_WRONG, null);
      await eventually(() => game.moves.length === 1);
      expect(toUci(game.moves[0]!)).toBe('a2a3');
      gameManager.resign(game.gameId, game.black!.playerId);
    }
  });

  it('level 7 (Orion), the custom strength and games without a character play the engine’s choice, one line', async () => {
    engine = new FakeEngine({ lines: () => OPENING_LINES });
    useEngine(engine);
    const level7 = resolveBotStrength({ level: 7 }, LIMITS);
    const custom = resolveBotStrength({ elo: 1800 }, LIMITS);
    const games = [
      gameManager.createBotGame(newPlayer(), 'black', level7, null, 'orion'),
      gameManager.createBotGame(newPlayer(), 'black', custom, null, 'custom'),
      gameManager.createBotGame(newPlayer(), 'black', LEVEL_1, null),
    ];
    await eventually(() => games.every((game) => game.moves.length === 1));
    for (const game of games) expect(toUci(game.moves[0]!)).toBe('a2a3');
    for (const request of engine.requests) expect(request.multiPv).toBeUndefined();
  });

  it('a finished game keeps its character: saved with the id, and the past game shows it', async () => {
    engine = new FakeEngine(fakeLineScript(['f2f3', 'g2g4']));
    useEngine(engine);
    const player = newPlayer();
    const game = gameManager.createBotGame(player, 'black', LEVEL_1, null, 'pip');
    await eventually(() => game.moves.length === 1);
    gameManager.resign(game.gameId, player.playerId);
    await waitForGameSaves();

    expect(savedGames().at(-1)!.game).toMatchObject({
      botCharacterId: 'pip',
      blackName: player.name,
      whiteName: 'Pip · Level 1',
    });
    const past = await getPastGame(player, game.gameId);
    expect(past.bot).toEqual({
      color: 'white',
      name: 'Pip · Level 1',
      level: 1,
      elo: 600,
      characterId: 'pip',
    });
  });
});

describe('the bot state is on the game (#234): no per-game maps', () => {
  it('a running search is game.bot.moveSearch, for the position it was asked at; gone once played', async () => {
    engine = new FakeEngine({ delayMs: 100 });
    useEngine(engine);
    const game = gameManager.createBotGame(newPlayer(), 'black', LEVEL_1, null);
    expect(game.bot!.moveSearch).toMatchObject({ token: botMoveToken(game) });
    expect(getPendingBotSearches()).toBe(1);

    await eventually(() => game.moves.length === 1);
    expect(game.bot!.moveSearch).toBeUndefined();
    expect(getPendingBotSearches()).toBe(0);
  });

  it('a failure is kept on the game until the move is played', async () => {
    let calls = 0;
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    useEngine({
      bestMove: async (request) => {
        calls += 1;
        if (calls === 1) throw new Error('boom');
        await held;
        return engine.bestMove(request);
      },
      evaluate: async () => ({}),
      status: () => engine.status(),
      warmUp: () => engine.warmUp(),
      stop: async () => {},
    });
    const game = gameManager.createBotGame(newPlayer(), 'black', LEVEL_1, null);
    await eventually(() => calls === 2); // the retry is searching
    expect(game.bot!.failedMoveToken).toBe(botMoveToken(game));

    release();
    await eventually(() => game.moves.length === 1);
    expect(game.bot!.failedMoveToken).toBeUndefined();
  });

  it('clearing the games aborts their searches with them', async () => {
    engine = new FakeEngine({ delayMs: 200 });
    useEngine(engine);
    gameManager.createBotGame(newPlayer(), 'black', LEVEL_1, null);
    await eventually(() => engine.requests.length === 1);

    gameManager.clear();
    expect(engine.requests[0]?.signal?.aborted).toBe(true);
    expect(getPendingBotSearches()).toBe(0);
  });

  it('the engine state is never sent to the browser', async () => {
    engine = new FakeEngine({ delayMs: 100 });
    useEngine(engine);
    const game = gameManager.createBotGame(newPlayer(), 'black', LEVEL_1, null);
    expect(game.bot!.moveSearch).toBeDefined();
    expect(JSON.stringify(getGameView(game))).not.toMatch(
      /moveSearch|failedMoveToken|hintSearch|token/,
    );
  });
});
