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
import { gameManager } from '../../../src/services/game-manager.js';

const LEVEL_1 = resolveBotStrength(
  { level: 1 },
  { eloRange: { min: 1320, max: 3190 }, maxMovetimeMs: 1_500 },
);

const newPlayer = (): Player => {
  const playerId = randomUUID();
  return { playerId, name: `player-${playerId.slice(0, 4)}` };
};
const botGame = (player: Player) =>
  gameManager.createBotGame(player, 'white', LEVEL_1, 'fake', null);

/** 409 GAME_IN_PROGRESS pointing at this game. */
const inProgress = (gameId: string, status: 'waiting' | 'active') =>
  expect.objectContaining({
    statusCode: 409,
    code: 'GAME_IN_PROGRESS',
    details: { gameId, status },
  });

/** How many games the server holds. */
const gamesInMemory = () => {
  const { waiting, active } = gameManager.getLiveGameStats();
  return waiting + active;
};

beforeEach(() => {
  gameManager.clear();
});
afterEach(() => {
  gameManager.clear();
});

describe('creating a game while you have one → 409 GAME_IN_PROGRESS, nothing created', () => {
  it('your game is waiting for an opponent', () => {
    const alice = newPlayer();
    const waiting = gameManager.createGame(alice, 'white');

    expect(() => gameManager.createGame(alice, 'black')).toThrow(
      inProgress(waiting.gameId, 'waiting'),
    );
    expect(gamesInMemory()).toBe(1);
    expect(gameManager.getGame(waiting.gameId).status).toBe('waiting'); // never cancelled for you
  });

  it('your game is being played, as its creator or as the player who joined', () => {
    const [alice, bob] = [newPlayer(), newPlayer()];
    const { gameId } = gameManager.createGame(alice, 'white');
    gameManager.joinAsPlayer(gameId, bob);

    expect(() => gameManager.createGame(alice, 'white')).toThrow(inProgress(gameId, 'active'));
    expect(() => gameManager.createGame(bob, 'white')).toThrow(inProgress(gameId, 'active'));
    expect(gamesInMemory()).toBe(1);
  });

  it('your game is against the computer', () => {
    const alice = newPlayer();
    const { gameId } = botGame(alice);

    expect(() => gameManager.createGame(alice, 'white')).toThrow(inProgress(gameId, 'active'));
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
    const { gameId } = gameManager.createGame(alice, 'white');
    expect(() => botGame(alice)).toThrow(inProgress(gameId, 'waiting'));

    gameManager.joinAsPlayer(gameId, bob);
    expect(() => botGame(alice)).toThrow(inProgress(gameId, 'active'));
    expect(() => botGame(bob)).toThrow(inProgress(gameId, 'active'));
  });
});

describe('joining a game', () => {
  it('while your own game waits → 409 GAME_IN_PROGRESS; both games stay as they were', () => {
    const [alice, bob] = [newPlayer(), newPlayer()];
    const alices = gameManager.createGame(alice, 'white');
    const bobs = gameManager.createGame(bob, 'white');

    expect(() => gameManager.joinAsPlayer(alices.gameId, bob)).toThrow(
      inProgress(bobs.gameId, 'waiting'),
    );
    expect(gameManager.getGame(alices.gameId)).toMatchObject({ status: 'waiting', black: null });
    expect(gameManager.getGame(bobs.gameId).status).toBe('waiting');
  });

  it('while you play another game, against a person or the computer → 409 GAME_IN_PROGRESS', () => {
    const [alice, carol] = [newPlayer(), newPlayer()];
    const { gameId: played } = gameManager.createGame(alice, 'white');
    gameManager.joinAsPlayer(played, newPlayer());
    const vsComputer = botGame(carol);
    const open = gameManager.createGame(newPlayer(), 'white');

    expect(() => gameManager.joinAsPlayer(open.gameId, alice)).toThrow(
      inProgress(played, 'active'),
    );
    expect(() => gameManager.joinAsPlayer(open.gameId, carol)).toThrow(
      inProgress(vsComputer.gameId, 'active'),
    );
    expect(gameManager.getGame(open.gameId).status).toBe('waiting');
  });

  it('your own game (your link, a refresh, another tab or device) → the game, unchanged', () => {
    const [alice, bob] = [newPlayer(), newPlayer()];
    const { gameId } = gameManager.createGame(alice, 'white');

    expect(gameManager.joinAsPlayer(gameId, alice)).toMatchObject({
      gameId,
      status: 'waiting',
      black: null,
    });

    gameManager.joinAsPlayer(gameId, bob);
    gameManager.makeMove(gameId, alice.playerId, { from: 'e2', to: 'e4' });
    for (const player of [alice, bob]) {
      expect(gameManager.joinAsPlayer(gameId, player)).toMatchObject({
        status: 'active',
        moves: [{ san: 'e4' }],
      });
    }
  });

  it('both seats taken → 409 GAME_FULL', () => {
    const { gameId } = gameManager.createGame(newPlayer(), 'white');
    gameManager.joinAsPlayer(gameId, newPlayer());

    expect(() => gameManager.joinAsPlayer(gameId, newPlayer())).toThrow(
      expect.objectContaining({ statusCode: 409, code: 'GAME_FULL' }),
    );
  });

  it('a game against the computer is full: a person can never join it', () => {
    const { gameId } = botGame(newPlayer());

    expect(() => gameManager.joinAsPlayer(gameId, newPlayer())).toThrow(
      expect.objectContaining({ code: 'GAME_FULL' }),
    );
  });

  it('a full game while you have one: you are told about yours first', () => {
    const { gameId: full } = gameManager.createGame(newPlayer(), 'white');
    gameManager.joinAsPlayer(full, newPlayer());
    const alice = newPlayer();
    const { gameId: mine } = gameManager.createGame(alice, 'white');

    expect(() => gameManager.joinAsPlayer(full, alice)).toThrow(inProgress(mine, 'waiting'));
  });
});

describe('the server limit (MAX_LIVE_GAMES: 10 in tests) comes after your own game', () => {
  /** Fills the server with waiting games of other players. */
  const fillServer = () => {
    const ids: string[] = [];
    while (gamesInMemory() < 10) ids.push(gameManager.createGame(newPlayer(), 'white').gameId);
    return ids;
  };
  const serverFull = expect.objectContaining({ statusCode: 503, code: 'TOO_MANY_LIVE_GAMES' });

  it('no game of your own: creating, or starting a game against the computer → 503 TOO_MANY_LIVE_GAMES', () => {
    fillServer();
    const alice = newPlayer();

    expect(() => gameManager.createGame(alice, 'white')).toThrow(serverFull);
    expect(() => botGame(alice)).toThrow(serverFull);
    expect(gamesInMemory()).toBe(10);
  });

  it('your own game among them: 409 GAME_IN_PROGRESS, not the server limit', () => {
    const alice = newPlayer();
    const { gameId } = gameManager.createGame(alice, 'white');
    fillServer();

    expect(() => gameManager.createGame(alice, 'white')).toThrow(inProgress(gameId, 'waiting'));
    expect(() => botGame(alice)).toThrow(inProgress(gameId, 'waiting'));
  });

  it('joining a waiting game still works on a full server', () => {
    const [first] = fillServer();

    expect(gameManager.joinAsPlayer(first!, newPlayer()).status).toBe('active');
  });
});

describe('bot games: 503 BOT_BUSY at MAX_BOT_GAMES (3 by default)', () => {
  it('the fourth bot game at once is refused, with the player free to try again later', () => {
    for (let i = 0; i < 3; i++) botGame(newPlayer());
    const alice = newPlayer();

    expect(() => botGame(alice)).toThrow(
      expect.objectContaining({ statusCode: 503, code: 'BOT_BUSY' }),
    );
    expect(gameManager.getCurrentGameSummary(alice.playerId)).toBeNull();
    expect(gameManager.createGame(alice, 'white').status).toBe('waiting'); // a game against a person is fine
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
    const { gameId } = gameManager.createGame(alice, 'white');
    gameManager.joinAsPlayer(gameId, bob);
    gameManager.resign(gameId, alice.playerId);

    expect(gameManager.createGame(alice, 'white').status).toBe('waiting');
    expect(botGame(bob).status).toBe('active');
  });

  it('you cancelled it', () => {
    const alice = newPlayer();
    const { gameId } = gameManager.createGame(alice, 'white');
    gameManager.cancelWaitingGame(gameId, alice.playerId);

    expect(gameManager.createGame(alice, 'black').status).toBe('waiting');
  });

  it('you were away from your waiting game for a minute (counted even before its timer runs)', () => {
    const alice = newPlayer();
    gameManager.createGame(alice, 'white');
    jest.setSystemTime(Date.now() + CREATOR_AWAY_TIMEOUT_MS);

    const open = gameManager.createGame(newPlayer(), 'white');
    expect(gameManager.joinAsPlayer(open.gameId, alice).status).toBe('active');
  });

  it("the game's time ran out (White never moved; counted even before its timer runs)", () => {
    const [alice, bob] = [newPlayer(), newPlayer()];
    const { gameId } = gameManager.createGame(alice, 'white');
    gameManager.joinAsPlayer(gameId, bob);
    jest.setSystemTime(Date.now() + 60_500);

    expect(gameManager.createGame(alice, 'white').status).toBe('waiting');
    expect(gameManager.createGame(bob, 'white').status).toBe('waiting');
  });
});
