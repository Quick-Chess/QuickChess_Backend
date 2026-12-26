/**
 * One game per player (GitHub issue #175), through the games service: creating and bot games
 * check createGameEligibility, then the server limit (503 TOO_MANY_LIVE_GAMES), then for bot games
 * 503 BOT_BUSY; joining checks joinGameEligibility (already in this game → opened unchanged;
 * another game → 409 GAME_IN_PROGRESS; both seats taken → 409 GAME_FULL). The rules alone:
 * game-eligibility.test.ts.
 */
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { resolveBotStrength } from '../../../src/engine/strength.js';
import { CREATOR_AWAY_TIMEOUT_MS, type Player } from '../../../src/game/types.js';
import {
  cancelWaitingGame,
  clearGames,
  createBotGame,
  createGame,
  getCurrentGameOf,
  getGame,
  getLiveGameStats,
  joinGame,
  makeMove,
  resign,
} from '../../../src/services/games.service.js';

const LEVEL_1 = resolveBotStrength(
  { level: 1 },
  { eloRange: { min: 1320, max: 3190 }, maxMovetimeMs: 1_500 },
);

const newPlayer = (): Player => {
  const playerId = randomUUID();
  return { playerId, name: `player-${playerId.slice(0, 4)}` };
};
const botGame = (player: Player) => createBotGame(player, 'white', LEVEL_1, 'fake', null);

/** 409 GAME_IN_PROGRESS pointing at this game. */
const inProgress = (gameId: string, status: 'waiting' | 'active') =>
  expect.objectContaining({
    statusCode: 409,
    code: 'GAME_IN_PROGRESS',
    details: { gameId, status },
  });

/** How many games the server holds. */
const gamesInMemory = () => {
  const { waiting, active } = getLiveGameStats();
  return waiting + active;
};

beforeEach(() => {
  clearGames();
});
afterEach(() => {
  clearGames();
});

describe('creating a game while you have one → 409 GAME_IN_PROGRESS, nothing created', () => {
  it('your game is waiting for an opponent', () => {
    const alice = newPlayer();
    const waiting = createGame(alice, 'white');

    expect(() => createGame(alice, 'black')).toThrow(inProgress(waiting.gameId, 'waiting'));
    expect(gamesInMemory()).toBe(1);
    expect(getGame(waiting.gameId).status).toBe('waiting'); // never cancelled for you
  });

  it('your game is being played, as its creator or as the player who joined', () => {
    const [alice, bob] = [newPlayer(), newPlayer()];
    const { gameId } = createGame(alice, 'white');
    joinGame(gameId, bob);

    expect(() => createGame(alice, 'white')).toThrow(inProgress(gameId, 'active'));
    expect(() => createGame(bob, 'white')).toThrow(inProgress(gameId, 'active'));
    expect(gamesInMemory()).toBe(1);
  });

  it('your game is against the computer', () => {
    const alice = newPlayer();
    const { gameId } = botGame(alice);

    expect(() => createGame(alice, 'white')).toThrow(inProgress(gameId, 'active'));
  });
});

describe('starting a game against the computer while you have one → 409 GAME_IN_PROGRESS', () => {
  it('another game against the computer (it was BOT_GAME_LIMIT)', () => {
    const alice = newPlayer();
    const { gameId } = botGame(alice);

    expect(() => botGame(alice)).toThrow(inProgress(gameId, 'active'));
    expect(gamesInMemory()).toBe(1);
  });

  it('a game against a person, waiting or being played', () => {
    const [alice, bob] = [newPlayer(), newPlayer()];
    const { gameId } = createGame(alice, 'white');
    expect(() => botGame(alice)).toThrow(inProgress(gameId, 'waiting'));

    joinGame(gameId, bob);
    expect(() => botGame(alice)).toThrow(inProgress(gameId, 'active'));
    expect(() => botGame(bob)).toThrow(inProgress(gameId, 'active'));
  });
});

describe('joining a game', () => {
  it('while your own game waits → 409 GAME_IN_PROGRESS; both games stay as they were', () => {
    const [alice, bob] = [newPlayer(), newPlayer()];
    const alices = createGame(alice, 'white');
    const bobs = createGame(bob, 'white');

    expect(() => joinGame(alices.gameId, bob)).toThrow(inProgress(bobs.gameId, 'waiting'));
    expect(getGame(alices.gameId)).toMatchObject({ status: 'waiting', black: null });
    expect(getGame(bobs.gameId).status).toBe('waiting');
  });

  it('while you play another game, against a person or the computer → 409 GAME_IN_PROGRESS', () => {
    const [alice, carol] = [newPlayer(), newPlayer()];
    const { gameId: played } = createGame(alice, 'white');
    joinGame(played, newPlayer());
    const vsComputer = botGame(carol);
    const open = createGame(newPlayer(), 'white');

    expect(() => joinGame(open.gameId, alice)).toThrow(inProgress(played, 'active'));
    expect(() => joinGame(open.gameId, carol)).toThrow(inProgress(vsComputer.gameId, 'active'));
    expect(getGame(open.gameId).status).toBe('waiting');
  });

  it('your own game (your link, a refresh, another tab or device) → the game, unchanged', () => {
    const [alice, bob] = [newPlayer(), newPlayer()];
    const { gameId } = createGame(alice, 'white');

    expect(joinGame(gameId, alice)).toMatchObject({ gameId, status: 'waiting', black: null });

    joinGame(gameId, bob);
    makeMove(gameId, alice.playerId, { from: 'e2', to: 'e4' });
    for (const player of [alice, bob]) {
      expect(joinGame(gameId, player)).toMatchObject({ status: 'active', moves: [{ san: 'e4' }] });
    }
  });

  it('both seats taken → 409 GAME_FULL', () => {
    const { gameId } = createGame(newPlayer(), 'white');
    joinGame(gameId, newPlayer());

    expect(() => joinGame(gameId, newPlayer())).toThrow(
      expect.objectContaining({ statusCode: 409, code: 'GAME_FULL' }),
    );
  });

  it('a game against the computer is full: a person can never join it', () => {
    const { gameId } = botGame(newPlayer());

    expect(() => joinGame(gameId, newPlayer())).toThrow(
      expect.objectContaining({ code: 'GAME_FULL' }),
    );
  });

  it('a full game while you have one: you are told about yours first', () => {
    const { gameId: full } = createGame(newPlayer(), 'white');
    joinGame(full, newPlayer());
    const alice = newPlayer();
    const { gameId: mine } = createGame(alice, 'white');

    expect(() => joinGame(full, alice)).toThrow(inProgress(mine, 'waiting'));
  });
});

describe('the server limit (MAX_LIVE_GAMES: 10 in tests) comes after your own game', () => {
  /** Fills the server with waiting games of other players. */
  const fillServer = () => {
    const ids: string[] = [];
    while (gamesInMemory() < 10) ids.push(createGame(newPlayer(), 'white').gameId);
    return ids;
  };
  const serverFull = expect.objectContaining({ statusCode: 503, code: 'TOO_MANY_LIVE_GAMES' });

  it('no game of your own: creating, or starting a game against the computer → 503 TOO_MANY_LIVE_GAMES', () => {
    fillServer();
    const alice = newPlayer();

    expect(() => createGame(alice, 'white')).toThrow(serverFull);
    expect(() => botGame(alice)).toThrow(serverFull);
    expect(gamesInMemory()).toBe(10);
  });

  it('your own game among them: 409 GAME_IN_PROGRESS, not the server limit', () => {
    const alice = newPlayer();
    const { gameId } = createGame(alice, 'white');
    fillServer();

    expect(() => createGame(alice, 'white')).toThrow(inProgress(gameId, 'waiting'));
    expect(() => botGame(alice)).toThrow(inProgress(gameId, 'waiting'));
  });

  it('joining a waiting game still works on a full server', () => {
    const [first] = fillServer();

    expect(joinGame(first!, newPlayer()).status).toBe('active');
  });
});

describe('bot games: 503 BOT_BUSY at MAX_BOT_GAMES (3 by default)', () => {
  it('the fourth bot game at once is refused, with the player free to try again later', () => {
    for (let i = 0; i < 3; i++) botGame(newPlayer());
    const alice = newPlayer();

    expect(() => botGame(alice)).toThrow(
      expect.objectContaining({ statusCode: 503, code: 'BOT_BUSY' }),
    );
    expect(getCurrentGameOf(alice.playerId)).toBeNull();
    expect(createGame(alice, 'white').status).toBe('waiting'); // a game against a person is fine
  });
});

describe('free again once your game is gone', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('it finished (resigned)', () => {
    const [alice, bob] = [newPlayer(), newPlayer()];
    const { gameId } = createGame(alice, 'white');
    joinGame(gameId, bob);
    resign(gameId, alice.playerId);

    expect(createGame(alice, 'white').status).toBe('waiting');
    expect(botGame(bob).status).toBe('active');
  });

  it('you cancelled it', () => {
    const alice = newPlayer();
    const { gameId } = createGame(alice, 'white');
    cancelWaitingGame(gameId, alice.playerId);

    expect(createGame(alice, 'black').status).toBe('waiting');
  });

  it('you were away from your waiting game for a minute (counted even before its timer runs)', () => {
    const alice = newPlayer();
    createGame(alice, 'white');
    jest.setSystemTime(Date.now() + CREATOR_AWAY_TIMEOUT_MS);

    const open = createGame(newPlayer(), 'white');
    expect(joinGame(open.gameId, alice).status).toBe('active');
  });

  it("the game's time ran out (White never moved; counted even before its timer runs)", () => {
    const [alice, bob] = [newPlayer(), newPlayer()];
    const { gameId } = createGame(alice, 'white');
    joinGame(gameId, bob);
    jest.setSystemTime(Date.now() + 60_500);

    expect(createGame(alice, 'white').status).toBe('waiting');
    expect(createGame(bob, 'white').status).toBe('waiting');
  });
});
