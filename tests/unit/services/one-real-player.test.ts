/**
 * A game needs one real player (GitHub issue #166): the game service refuses the computer's id
 * before anything changes, refuses a game that breaks the rule when it starts (and removes it),
 * and such a game is never saved.
 */
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from '@jest/globals';
import { resolveBotStrength } from '../../../src/engine/strength.js';
import { BOT_PLAYER_ID } from '../../../src/game/bot.js';
import type { Game, Player } from '../../../src/game/types.js';
import { InternalError } from '../../../src/lib/errors/index.js';
import { setLogListener, type LogDetails } from '../../../src/lib/logger/index.js';
import { onGameRemoved } from '../../../src/services/game-events.js';
import { saveFinishedGame, waitForGameSaves } from '../../../src/services/game-records.service.js';
import { gameManager } from '../../../src/services/game-manager.js';
import { clearSavedGames, savedGames } from '../../support/memory-repositories.js';

const LEVEL_1 = resolveBotStrength(
  { level: 1 },
  { eloRange: { min: 1320, max: 3190 }, maxMovetimeMs: 1_500 },
);
const THE_COMPUTER: Player = { playerId: BOT_PLAYER_ID, name: 'Stockfish' };
const newPlayer = (): Player => {
  const playerId = randomUUID();
  return { playerId, name: `player-${playerId.slice(0, 4)}` };
};

let logs: LogDetails[];
beforeEach(() => {
  gameManager.clear();
  clearSavedGames();
  logs = [];
  setLogListener((entry) => logs.push(entry.details));
});
afterEach(() => {
  gameManager.clear();
  setLogListener(undefined);
});

describe('the computer never takes a player seat', () => {
  it('creating a game as the computer → 500, no game made', () => {
    const removed: string[] = [];
    const stop = onGameRemoved((id) => removed.push(id));
    expect(() => gameManager.createGame(THE_COMPUTER, 'white')).toThrow(InternalError);
    stop();
    expect(removed).toEqual([]);
  });

  it('starting a bot game as the computer → 500, no bot game made', () => {
    expect(() => gameManager.createBotGame(THE_COMPUTER, 'white', LEVEL_1, null)).toThrow(
      InternalError,
    );
    expect(gameManager.countActiveBotGames()).toBe(0);
  });

  it('joining as the computer → 500; the game still waits for a real opponent', () => {
    const alice = newPlayer();
    const game = gameManager.createGame(alice, 'white');
    expect(() => gameManager.joinAsPlayer(game.gameId, THE_COMPUTER)).toThrow(InternalError);
    expect(gameManager.findGame(game.gameId)).toMatchObject({ status: 'waiting', black: null });

    // A real player can still join.
    expect(gameManager.joinAsPlayer(game.gameId, newPlayer()).status).toBe('active');
  });

  it('a bot game made the normal way passes the rule', () => {
    const game = gameManager.createBotGame(newPlayer(), 'black', LEVEL_1, null);
    expect(game.status).toBe('active');
    expect(game.white?.playerId).toBe(BOT_PLAYER_ID);
    expect(game.black?.playerId).not.toBe(BOT_PLAYER_ID);
  });
});

describe('the safety net when a game starts', () => {
  it('a join that would start a game with the computer in a seat is refused and removed; the error is logged', () => {
    const game = gameManager.createGame(newPlayer(), 'white');
    // A bug elsewhere put the computer in the waiting creator's seat.
    gameManager.findGame(game.gameId)!.white = { ...THE_COMPUTER };

    const removed: string[] = [];
    const stop = onGameRemoved((id) => removed.push(id));
    expect(() => gameManager.joinAsPlayer(game.gameId, newPlayer())).toThrow(InternalError);
    stop();

    // The refused game was removed: it never starts.
    expect(removed).toEqual([game.gameId]);
    expect(gameManager.findGame(game.gameId)).toBeUndefined();
    expect(logs.some((l) => l.message === 'a game without one real player was refused')).toBe(true);
  });
});

describe('saving', () => {
  const finished = (white: Player, black: Player, bot: Game['bot']): Game =>
    ({
      gameId: 'Zz234567',
      white,
      black,
      bot,
      takebacks: 0,
      hintsUsed: 0,
      hintPlies: [],
      timeControl: { initialMs: 600_000, incrementMs: 0 },
      clock: { whiteMs: 1, blackMs: 1, running: null },
      fen: '4k3/8/8/8/8/8/8/4K3 w - - 0 1',
      moves: [],
      result: { winner: null, reason: 'stalemate' },
      createdAt: new Date('2026-12-01T00:00:00Z'),
      startedAt: new Date('2026-12-01T00:00:01Z'),
      endedAt: new Date('2026-12-01T00:01:00Z'),
    }) as unknown as Game;

  it('computer against computer is never saved, and the error is logged', async () => {
    saveFinishedGame(
      finished(THE_COMPUTER, THE_COMPUTER, {
        color: 'white',
        strength: LEVEL_1,
        characterId: null,
        engine: null,
      }),
    );
    await waitForGameSaves();

    expect(savedGames()).toHaveLength(0);
    const entry = logs.find((l) => l.message === 'a game without one real player was not saved');
    expect(entry?.level).toBe('error');
    expect({ ...entry?.context, ...entry?.data }).toMatchObject({ gameId: 'Zz234567' });
  });

  it('a person against the computer is saved', async () => {
    saveFinishedGame(
      finished(newPlayer(), THE_COMPUTER, {
        color: 'black',
        strength: LEVEL_1,
        characterId: null,
        engine: null,
      }),
    );
    await waitForGameSaves();
    expect(savedGames()).toHaveLength(1);
  });
});
