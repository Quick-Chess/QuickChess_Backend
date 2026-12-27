/**
 * Games against the computer over HTTP (GitHub issue #62), with the fake engine:
 * GET /bots, POST /games/bot (every level and colour, a custom Elo, each validation error,
 * GAME_IN_PROGRESS (#175), TOO_MANY_LIVE_GAMES, BOT_BUSY with Retry-After, BOT_UNAVAILABLE, 401,
 * no request limit, #195),
 * the lobby (GET /me/game), and the past-games and stats filters with a mix of games.
 */
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { createApp } from '../../../src/app.js';
import { EnginePool } from '../../../src/engine/engine-pool.js';
import {
  approxEloOf,
  BOT_CHARACTERS,
  BOT_LEVELS,
  characterOfLevel,
  FakeEngine,
  LEVEL_CHARACTER_IDS,
  setEngine,
} from '../../../src/engine/index.js';
import { GAME_ID_PATTERN } from '../../../src/game/game-id.js';
import { clearBotSearches, startBotPlayer } from '../../../src/services/bot-player.service.js';
import { setBotGamesEnabled } from '../../../src/services/bots.service.js';
import { waitForGameSaves } from '../../../src/services/game-records.service.js';
import { gameManager } from '../../../src/services/game-manager.js';
import { clearSavedGames, clearUsers } from '../../support/memory-repositories.js';
import { createTestPlayer, type TestPlayer } from '../../support/players.js';
import { request } from '../../support/request.js';

const app = createApp();
let engine: FakeEngine;
let stopBotPlayer: () => void;

beforeEach(() => {
  gameManager.clear();
  clearUsers();
  clearSavedGames();
  clearBotSearches();
  engine = new FakeEngine();
  setEngine(engine);
  setBotGamesEnabled(true);
  stopBotPlayer = startBotPlayer();
});

afterEach(() => {
  stopBotPlayer();
  gameManager.clear();
  setEngine(undefined);
  setBotGamesEnabled(undefined);
});

function startBotGame(player: TestPlayer, body?: unknown) {
  const req = request(app).post('/games/bot').set('Cookie', player.cookie);
  return body === undefined ? req : req.send(body as object);
}

/** An engine pool with no binary: what a server without Stockfish has. */
const engineNotInstalled = () =>
  new EnginePool({
    size: 1,
    queueTimeoutMs: 3_000,
    maxMovetimeMs: 1_500,
    hashMb: 16,
    spawn: undefined,
    unavailableReason: 'STOCKFISH_PATH is not set',
  });

describe('GET /bots', () => {
  it('public: the engine, the characters, the 8 levels, the custom ranges and 10+0; cached 5 minutes', async () => {
    const res = await request(app).get('/bots');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=300');
    expect(res.body).toEqual({
      enabled: true,
      engine: { name: 'Fake engine' },
      characters: BOT_CHARACTERS.map((character) => ({
        id: character.id,
        name: character.name,
        level: character.level,
        approxElo: approxEloOf(character),
        style: character.style,
        tagline: character.tagline,
        bio: character.bio,
        avatarKey: character.avatarKey,
      })),
      levels: BOT_LEVELS.map(({ level, name, approxElo, description }) => ({
        level,
        name,
        approxElo,
        description,
      })),
      custom: {
        eloMin: 1320,
        eloMax: 3190,
        thinkMsMin: 200,
        thinkMsMax: 1500,
        thinkMsDefault: 1000,
      },
      timeControls: [{ initialMs: 600_000, incrementMs: 0 }],
      hintsPerGame: 3,
    });
    expect(res.body.levels).toHaveLength(8);
    // One character per level (#141), then the custom strength.
    expect(res.body.characters.map((c: { level: number | null }) => c.level)).toEqual([
      1,
      2,
      3,
      4,
      5,
      6,
      7,
      8,
      null,
    ]);
    // Nothing of the engine's settings (skill levels, depths, style tolerances) is shown.
    expect(JSON.stringify(res.body)).not.toMatch(/skillLevel|depth|movetime|tolerance/i);
  });

  it('switched off (BOT_GAMES_ENABLED=false): enabled false, no engine, no custom range', async () => {
    setBotGamesEnabled(false);
    const res = await request(app).get('/bots');
    expect(res.status).toBe(200);
    expect(res.headers['cache-control']).toBe('public, max-age=30');
    expect(res.body).toMatchObject({ enabled: false, engine: null, custom: null });
    expect(res.body.levels).toHaveLength(8);
  });

  it('the engine is not installed: enabled false', async () => {
    setEngine(engineNotInstalled());
    const res = await request(app).get('/bots');
    expect(res.body).toMatchObject({ enabled: false, engine: null, custom: null });
  });
});

describe('POST /games/bot', () => {
  it('401 without a session', async () => {
    const res = await request(app).post('/games/bot').send({ level: 1 });
    expect(res.status).toBe(401);
  });

  it.each(BOT_LEVELS.map(({ level }) => level))(
    'level %i, each colour: an active game at once, against the computer',
    async (level) => {
      for (const color of ['white', 'black', 'random'] as const) {
        const player = await createTestPlayer();
        const res = await startBotGame(player, { level, color });
        expect(res.status).toBe(201);
        const yourColor = res.body.yourColor as 'white' | 'black';
        if (color !== 'random') expect(yourColor).toBe(color);
        const botColor = yourColor === 'white' ? 'black' : 'white';
        // A bare level plays as that level's character (#141).
        const character = characterOfLevel(level)!;
        const name = `${character.name} · Level ${level}`;
        expect(res.body).toMatchObject({
          gameId: expect.stringMatching(GAME_ID_PATTERN),
          status: 'active',
          timeControl: { initialMs: 600_000, incrementMs: 0 },
          bot: { color: botColor, level, name, characterId: character.id },
          [yourColor]: { name: player.name },
          [botColor]: { name },
          takebacks: 0,
        });
        // The engine's name is saved with the game.
        expect(gameManager.getGame(res.body.gameId as string).bot?.engine).toBe('Fake engine');
        gameManager.resign(res.body.gameId as string, player.playerId);
      }
    },
  );

  it.each(LEVEL_CHARACTER_IDS)(
    'character %s: its level and name, saved on the game (#141)',
    async (characterId) => {
      const character = BOT_CHARACTERS.find(({ id }) => id === characterId)!;
      const player = await createTestPlayer();
      const res = await startBotGame(player, { characterId, color: 'white' });
      expect(res.status).toBe(201);
      expect(res.body.bot).toEqual({
        color: 'black',
        name: `${character.name} · Level ${character.level}`,
        level: character.level,
        elo: approxEloOf(character),
        characterId,
      });
      expect(gameManager.getGame(res.body.gameId as string).bot).toMatchObject({
        characterId,
        strength: { level: character.level },
      });
      gameManager.resign(res.body.gameId as string, player.playerId);
    },
  );

  it('the bot as White starts thinking at once; no colour means random', async () => {
    const player = await createTestPlayer();
    const res = await startBotGame(player, { level: 2, color: 'black' });
    expect(res.status).toBe(201);
    expect(engine.requests).toHaveLength(1); // its first search is queued straight away
    expect(engine.requests[0]).toMatchObject({ moves: [], gameId: res.body.gameId });

    const other = await createTestPlayer();
    const random = await startBotGame(other, { level: 2 });
    expect(random.status).toBe(201);
    expect(['white', 'black']).toContain(random.body.yourColor);
  });

  it('GET /games/:id: its one person reads it with their colour; anyone else → 403 GAME_PRIVATE (#188, #201)', async () => {
    const player = await createTestPlayer();
    const started = await startBotGame(player, { level: 2, color: 'white' });
    const gameId = started.body.gameId as string;

    const own = await request(app).get(`/games/${gameId}`).set('Cookie', player.cookie);
    const stranger = await createTestPlayer();
    const other = await request(app).get(`/games/${gameId}`).set('Cookie', stranger.cookie);

    expect(own.status).toBe(200);
    expect(own.body).toMatchObject({
      status: 'active',
      role: 'player',
      yourColor: 'white',
      visibility: 'private',
      bot: { color: 'black' },
    });
    expect(other.status).toBe(403);
    expect(other.body.error.code).toBe('GAME_PRIVATE');
  });

  it('a public bot game (#201): visibility in the request; anyone signed in reads the spectator view', async () => {
    const player = await createTestPlayer();
    const started = await startBotGame(player, { level: 2, color: 'white', visibility: 'public' });
    expect(started.status).toBe(201);
    expect(started.body).toMatchObject({ visibility: 'public', role: 'player' });

    const stranger = await createTestPlayer();
    const watched = await request(app)
      .get(`/games/${started.body.gameId as string}`)
      .set('Cookie', stranger.cookie);

    expect(watched.status).toBe(200);
    expect(watched.body).toMatchObject({
      role: 'spectator',
      yourColor: null,
      status: 'active',
      bot: { color: 'black' },
    });
  });

  it('a bad visibility in a bot game → 400 VALIDATION_ERROR', async () => {
    const res = await startBotGame(await createTestPlayer(), { level: 2, visibility: 'everyone' });

    expect(res.status).toBe(400);
    expect(JSON.stringify(res.body.error.details)).toContain('visibility');
  });

  it('a custom Elo, with and without a think time; 10+0 may be named', async () => {
    const alice = await createTestPlayer();
    const res = await startBotGame(alice, {
      elo: 1800,
      thinkMs: 500,
      color: 'white',
      timeControl: { initialMs: 600_000, incrementMs: 0 },
    });
    expect(res.status).toBe(201);
    expect(res.body.bot).toEqual({
      color: 'black',
      name: 'Stockfish · 1800',
      level: null,
      elo: 1800,
      characterId: 'custom',
    });
    expect(gameManager.getGame(res.body.gameId as string).bot?.strength).toMatchObject({
      elo: 1800,
      thinkMs: 500,
      strength: { elo: 1800 },
    });

    const bob = await createTestPlayer();
    const plain = await startBotGame(bob, { elo: 3190, color: 'white' });
    expect(plain.status).toBe(201);
    expect(gameManager.getGame(plain.body.gameId as string).bot?.strength.thinkMs).toBe(1000);
  });

  it.each([
    ['no body', undefined, 'characterId'],
    ['neither a character, a level nor an elo', { color: 'white' }, 'characterId'],
    ['a level and an elo', { level: 3, elo: 1800 }, 'characterId'],
    ['a character and a level', { characterId: 'pip', level: 1 }, 'characterId'],
    ['a character and an elo', { characterId: 'pip', elo: 1800 }, 'characterId'],
    ['an unknown character', { characterId: 'nobody' }, 'characterId'],
    ['the custom entry as a character (it takes an elo)', { characterId: 'custom' }, 'characterId'],
    ['a character id that is not text', { characterId: 3 }, 'characterId'],
    ['level 0', { level: 0 }, 'level'],
    ['level 9', { level: 9 }, 'level'],
    ['a fractional level', { level: 2.5 }, 'level'],
    ['a level as text', { level: '3' }, 'level'],
    ['an elo below the engine’s range', { elo: 1319 }, 'elo'],
    ['an elo above it', { elo: 3191 }, 'elo'],
    ['a think time too short', { elo: 1800, thinkMs: 199 }, 'thinkMs'],
    ['a think time above BOT_MAX_MOVETIME_MS', { elo: 1800, thinkMs: 1501 }, 'thinkMs'],
    ['a think time with a level', { level: 3, thinkMs: 500 }, 'thinkMs'],
    ['an unknown colour', { level: 3, color: 'green' }, 'color'],
    [
      'another time control',
      { level: 3, timeControl: { initialMs: 300_000, incrementMs: 0 } },
      'timeControl',
    ],
    ['a time control that isn’t an object', { level: 3, timeControl: '10+0' }, 'timeControl'],
    ['not an object', [1, 2], undefined],
  ])('400 VALIDATION_ERROR: %s', async (_name, body, field) => {
    const player = await createTestPlayer();
    const res = await startBotGame(player, body);
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('VALIDATION_ERROR');
    if (field) {
      expect(JSON.stringify(res.body.error.details)).toContain(field);
    }
    expect(engine.requests).toHaveLength(0);
  });

  it('409 GAME_IN_PROGRESS: one game at a time (#175), with the current game’s id', async () => {
    const player = await createTestPlayer();
    const first = await startBotGame(player, { level: 1, color: 'white' });
    const second = await startBotGame(player, { level: 5 });
    expect(second.status).toBe(409);
    expect(second.body.error).toMatchObject({
      code: 'GAME_IN_PROGRESS',
      details: { gameId: first.body.gameId, status: 'active' },
    });

    // Once it is over, a new one can start.
    gameManager.resign(first.body.gameId as string, player.playerId);
    expect((await startBotGame(player, { level: 5 })).status).toBe(201);
  });

  it('a game against a person counts too, waiting or being played → 409 GAME_IN_PROGRESS (#175)', async () => {
    const player = await createTestPlayer();
    const other = await createTestPlayer();
    const human = gameManager.createGame(player, 'white');
    const waiting = await startBotGame(player, { level: 1 });
    expect(waiting.status).toBe(409);
    expect(waiting.body.error).toMatchObject({
      code: 'GAME_IN_PROGRESS',
      details: { gameId: human.gameId, status: 'waiting' },
    });

    gameManager.joinAsPlayer(human.gameId, other);
    for (const who of [player, other]) {
      const res = await startBotGame(who, { level: 1 });
      expect(res.body.error).toMatchObject({
        code: 'GAME_IN_PROGRESS',
        details: { gameId: human.gameId, status: 'active' },
      });
    }
    expect(engine.requests).toHaveLength(0);
  });

  it('503 BOT_BUSY with Retry-After: 30 when MAX_BOT_GAMES (3) are being played', async () => {
    for (let i = 0; i < 3; i++) {
      const res = await startBotGame(await createTestPlayer(), { level: 1, color: 'white' });
      expect(res.status).toBe(201);
    }
    const res = await startBotGame(await createTestPlayer(), { level: 1 });
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBe('30');
    expect(res.body.error.code).toBe('BOT_BUSY');
  });

  it('503 TOO_MANY_LIVE_GAMES (no Retry-After) when the server holds MAX_LIVE_GAMES (10) games, as for any create (#175)', async () => {
    for (let i = 0; i < 10; i++) gameManager.createGame(await createTestPlayer(), 'white');
    const res = await startBotGame(await createTestPlayer(), { level: 1 });
    expect(res.status).toBe(503);
    expect(res.headers['retry-after']).toBeUndefined();
    expect(res.body.error.code).toBe('TOO_MANY_LIVE_GAMES');
  });

  it('503 BOT_UNAVAILABLE when bot games are switched off, before anything is checked', async () => {
    setBotGamesEnabled(false);
    const res = await startBotGame(await createTestPlayer(), { level: 99 });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('BOT_UNAVAILABLE');
    expect(res.headers['retry-after']).toBeUndefined();
  });

  it('503 BOT_UNAVAILABLE when the engine can’t run (not installed, or it won’t start)', async () => {
    setEngine(engineNotInstalled());
    const res = await startBotGame(await createTestPlayer(), { level: 1 });
    expect(res.status).toBe(503);
    expect(res.body.error.code).toBe('BOT_UNAVAILABLE');

    const broken = new FakeEngine();
    broken.status = () => ({ ...engine.status(), info: undefined });
    broken.warmUp = () => Promise.reject(new Error('the handshake timed out'));
    setEngine(broken);
    const again = await startBotGame(await createTestPlayer(), { level: 1 });
    expect(again.status).toBe(503);
    expect(again.body.error.code).toBe('BOT_UNAVAILABLE');
  });

  it('the engine’s Elo range comes from its first start when it isn’t known yet', async () => {
    const cold = new FakeEngine();
    let warmed = 0;
    cold.status = () => ({ ...engine.status(), ...(warmed === 0 && { info: undefined }) });
    const warmUp = cold.warmUp.bind(cold);
    cold.warmUp = () => {
      warmed++;
      return warmUp();
    };
    setEngine(cold);
    const res = await startBotGame(await createTestPlayer(), { elo: 2000, color: 'white' });
    expect(res.status).toBe(201);
    expect(warmed).toBe(1);
  });

  it('no limit on how many bot games are started: 31 in a row, one at a time (#195)', async () => {
    const player = await createTestPlayer();
    for (let i = 0; i < 31; i++) {
      const res = await startBotGame(player, { level: 1, color: 'white' });
      expect(res.status).toBe(201);
      gameManager.resign(res.body.gameId as string, player.playerId);
    }
  });
});

describe('the lobby, past games and stats (opponent filters)', () => {
  it('GET /me/game is the bot game with its bot, so the app can offer “Continue”', async () => {
    const player = await createTestPlayer();
    const created = await startBotGame(player, { level: 4, color: 'white' });
    const res = await request(app).get('/me/game').set('Cookie', player.cookie);
    expect(res.status).toBe(200);
    expect(res.body).toEqual(
      expect.objectContaining({
        gameId: created.body.gameId,
        status: 'active',
        bot: {
          color: 'black',
          name: 'Ferris · Level 4',
          level: 4,
          elo: 1350,
          characterId: 'ferris',
        },
      }),
    );
  });

  it('counts and filters a mix of human, bot, aborted and takeback games', async () => {
    const alice = await createTestPlayer();
    const bob = await createTestPlayer();

    // Against bob: alice wins one (bob resigns), loses one (she resigns).
    for (const loser of [bob, alice]) {
      const game = gameManager.createGame(alice, 'white');
      gameManager.joinAsPlayer(game.gameId, bob);
      gameManager.resign(game.gameId, loser.playerId);
    }
    // Against the computer: a loss (she resigns), an aborted game, and a game with a takeback
    // she resigns (assisted: listed, not counted).
    const botGame = async () => {
      const res = await startBotGame(alice, { level: 1, color: 'white' });
      return gameManager.getGame(res.body.gameId as string);
    };
    const lost = await botGame();
    gameManager.resign(lost.gameId, alice.playerId);
    const aborted = await botGame();
    gameManager.abortBotGame(aborted.gameId, 'engine_failure');
    const assisted = await botGame();
    assisted.takebacks = 1; // what a takeback (#94) leaves behind
    gameManager.resign(assisted.gameId, alice.playerId);
    await waitForGameSaves();

    const get = (path: string) => request(app).get(path).set('Cookie', alice.cookie);

    expect((await get('/me/stats')).body).toEqual({ played: 2, wins: 1, losses: 1, draws: 0 });
    expect((await get('/me/stats?opponent=human')).body).toEqual({
      played: 2,
      wins: 1,
      losses: 1,
      draws: 0,
    });
    expect((await get('/me/stats?opponent=bot')).body).toEqual({
      played: 1,
      wins: 0,
      losses: 1,
      draws: 0,
    });

    const all = (await get('/me/past-games')).body;
    expect(all.total).toBe(5);
    const bots = (await get('/me/past-games?opponent=bot')).body;
    expect(bots.total).toBe(3);
    expect(bots.games.map((g: { gameId: string }) => g.gameId).sort()).toEqual(
      [lost.gameId, aborted.gameId, assisted.gameId].sort(),
    );
    const byId = Object.fromEntries(
      bots.games.map((g: { gameId: string }) => [g.gameId, g]),
    ) as Record<string, Record<string, unknown>>;
    expect(byId[aborted.gameId]).toMatchObject({
      outcome: 'aborted',
      result: { winner: null, reason: 'aborted' },
      assisted: false,
    });
    expect(byId[assisted.gameId]).toMatchObject({
      outcome: 'loss',
      takebacks: 1,
      assisted: true,
      hintsUsed: 0,
    });
    expect((await get('/me/past-games?opponent=human')).body.total).toBe(2);
    // An aborted game is not a draw.
    expect((await get('/me/past-games?result=draw')).body.total).toBe(0);
    expect((await get('/me/past-games?result=loss&opponent=bot')).body.total).toBe(2);

    const replay = (await get(`/me/past-games/${aborted.gameId}`)).body;
    expect(replay).toMatchObject({ outcome: 'aborted', assisted: false, hintsUsed: 0 });
  });

  it('400 VALIDATION_ERROR for an unknown opponent filter', async () => {
    const alice = await createTestPlayer();
    const stats = await request(app).get('/me/stats?opponent=all').set('Cookie', alice.cookie);
    expect(stats.status).toBe(400);
    expect(stats.body.error.code).toBe('VALIDATION_ERROR');
    const past = await request(app)
      .get('/me/past-games?opponent=robots')
      .set('Cookie', alice.cookie);
    expect(past.status).toBe(400);
  });
});
