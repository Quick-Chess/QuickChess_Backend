/**
 * The Spectate list (GitHub issue #243): gameManager.listSpectatable(playerId, { waiting }).
 *   listed       public games being played (people or the computer), most watched first, then
 *                the most recently started; public games by link waiting for their second
 *                player (unless waiting: false), newest first; at most SPECTATE_LIST_LIMIT
 *   never listed private games, Play searches, finished games still being saved, your own game
 */
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { resolveBotStrength } from '../../../src/engine/index.js';
import type { Player } from '../../../src/game/types.js';
import {
  GameManager,
  gameManager,
  SPECTATE_LIST_LIMIT,
} from '../../../src/services/game-manager.js';

const LEVEL_1 = resolveBotStrength(
  { level: 1 },
  { eloRange: { min: 1320, max: 3190 }, maxMovetimeMs: 1_500 },
);

const newPlayer = (name?: string): Player => {
  const playerId = randomUUID();
  return { playerId, name: name ?? `player-${playerId.slice(0, 4)}` };
};

/** A public (or private) game being played between two new players. */
function playedGame(visibility: 'public' | 'private' = 'public') {
  const [white, black] = [newPlayer(), newPlayer()];
  const game = gameManager.createGame(white, 'white', visibility);
  gameManager.joinAsPlayer(game.gameId, black);
  return { game, white, black };
}

/** `count` people watching the game. */
function watchers(gameId: string, count: number) {
  for (let i = 0; i < count; i++) gameManager.addSpectator(gameId, newPlayer());
}

const ids = (viewer: Player, waiting = true) =>
  gameManager.listSpectatable(viewer.playerId, { waiting }).map((tile) => tile.gameId);

beforeEach(() => {
  jest.useFakeTimers();
  gameManager.clear();
});
afterEach(() => {
  gameManager.clear();
  jest.useRealTimers();
});

describe('what is listed', () => {
  it('a public game being played: its players, time, moves, watchers, no moves or clocks', () => {
    const { game, white, black } = playedGame();
    gameManager.makeMove(game.gameId, white.playerId, { from: 'e2', to: 'e4' });
    watchers(game.gameId, 2);

    const [tile] = gameManager.listSpectatable(newPlayer().playerId, { waiting: true });

    expect(tile).toEqual({
      gameId: game.gameId,
      status: 'active',
      white: { name: white.name },
      black: { name: black.name },
      bot: null,
      timeControl: { initialMs: 600_000, incrementMs: 0 },
      moves: 1,
      spectators: 2,
      createdAt: game.createdAt,
      startedAt: game.startedAt,
    });
  });

  it('a public game against the computer: "vs computer" (bot), the person’s seat, not the bot’s', () => {
    const alice = newPlayer('alice');
    const game = gameManager.createBotGame(alice, 'white', LEVEL_1, null, null, 'public');

    const [tile] = gameManager.listSpectatable(newPlayer().playerId, { waiting: true });

    expect(tile).toMatchObject({
      gameId: game.gameId,
      status: 'active',
      white: { name: 'alice' },
      black: null,
      bot: { color: 'black', level: 1 },
    });
  });

  it('a public game by link waiting for its second player: the empty seat is null', () => {
    const alice = newPlayer('alice');
    const game = gameManager.createGame(alice, 'black', 'public');

    expect(gameManager.listSpectatable(newPlayer().playerId, { waiting: true })).toEqual([
      expect.objectContaining({
        gameId: game.gameId,
        status: 'waiting',
        white: null,
        black: { name: 'alice' },
        moves: 0,
        startedAt: null,
      }),
    ]);
  });

  it('waiting: false leaves the waiting games out', () => {
    const { game } = playedGame();
    gameManager.createGame(newPlayer(), 'white', 'public');

    expect(ids(newPlayer(), false)).toEqual([game.gameId]);
  });
});

describe('what is never listed', () => {
  it('private games (Spectators Off), waiting or played, with people or the computer', () => {
    playedGame('private');
    gameManager.createGame(newPlayer(), 'white', 'private');
    gameManager.createBotGame(newPlayer(), 'white', LEVEL_1, null, null, 'private');

    expect(ids(newPlayer())).toEqual([]);
  });

  it('a Play search (#242); once matched, the game is listed', () => {
    const search = gameManager.play(newPlayer());
    expect(ids(newPlayer())).toEqual([]);

    gameManager.play(newPlayer());

    expect(ids(newPlayer())).toEqual([search.gameId]);
  });

  it('your own game (you play it)', () => {
    const { game, white } = playedGame();
    const waiting = gameManager.createGame(newPlayer(), 'white', 'public');

    expect(ids(white)).toEqual([waiting.gameId]);
    expect(ids(newPlayer())).toContain(game.gameId);
  });

  it('a finished game still being saved', () => {
    const { game, white } = playedGame();
    gameManager.resign(game.gameId, white.playerId);

    expect(ids(newPlayer())).toEqual([]);
  });

  it('a game whose clock ran out meanwhile: ended now, not listed', () => {
    const { game, white, black } = playedGame();
    gameManager.makeMove(game.gameId, white.playerId, { from: 'e2', to: 'e4' });
    gameManager.makeMove(game.gameId, black.playerId, { from: 'e7', to: 'e5' });
    const live = gameManager.findGame(game.gameId)!;
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 601_000); // White's 10 minutes are gone

    expect(ids(newPlayer())).toEqual([]);
    expect(live.status).toBe('finished');
  });

  it('a waiting game whose creator has been away too long: removed, not listed', () => {
    const game = gameManager.createGame(newPlayer(), 'white', 'public');
    gameManager.updatePresence(game, { white: false, black: false });
    jest.spyOn(Date, 'now').mockReturnValue(Date.now() + 61_000);

    expect(ids(newPlayer())).toEqual([]);
    expect(gameManager.findGame(game.gameId)).toBeUndefined();
  });
});

describe('the order and the limit', () => {
  it('played games first, most watched first, then the most recently started', () => {
    const quiet = playedGame().game;
    jest.advanceTimersByTime(1_000);
    const newer = playedGame().game;
    const popular = playedGame().game;
    watchers(popular.gameId, 3);
    const waiting = gameManager.createGame(newPlayer(), 'white', 'public');

    expect(ids(newPlayer())).toEqual([popular.gameId, newer.gameId, quiet.gameId, waiting.gameId]);
  });

  it('waiting games newest first', () => {
    const older = gameManager.createGame(newPlayer(), 'white', 'public');
    jest.advanceTimersByTime(1_000);
    const newer = gameManager.createGame(newPlayer(), 'white', 'public');

    expect(ids(newPlayer())).toEqual([newer.gameId, older.gameId]);
  });

  it(`at most SPECTATE_LIST_LIMIT (${SPECTATE_LIST_LIMIT}); waiting games are dropped first`, () => {
    // More games than the tests' MAX_LIVE_GAMES (10): the slot check is skipped for this one.
    jest
      .spyOn(
        GameManager.prototype as unknown as { requireLiveGameSlot(): void },
        'requireLiveGameSlot',
      )
      .mockImplementation(() => undefined);
    const waiting = gameManager.createGame(newPlayer(), 'white', 'public');
    for (let i = 0; i < SPECTATE_LIST_LIMIT; i++) playedGame();

    const listed = ids(newPlayer());

    expect(listed).toHaveLength(SPECTATE_LIST_LIMIT);
    expect(listed).not.toContain(waiting.gameId);
  });
});
