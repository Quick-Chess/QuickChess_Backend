/**
 * The rules of who may take a seat (GitHub issue #175), as pure functions: given the game and the
 * player's current game, they answer or throw, and change nothing.
 */
import { randomUUID } from 'node:crypto';
import { beforeEach, describe, expect, it } from '@jest/globals';
import type { Game, Player } from '../../../src/game/types.js';
import {
  createGameEligibility,
  joinGameEligibility,
  watchGameEligibility,
} from '../../../src/services/game-eligibility.js';
import { gameManager } from '../../../src/services/game-manager.js';

const newPlayer = (): Player => {
  const playerId = randomUUID();
  return { playerId, name: `player-${playerId.slice(0, 4)}` };
};
const inProgress = (game: Game) =>
  expect.objectContaining({
    statusCode: 409,
    code: 'GAME_IN_PROGRESS',
    details: { gameId: game.gameId, status: game.status },
  });
/** The seats as they are, to check that a rule changed nothing. */
const seatsOf = (game: Game) => JSON.stringify([game.white, game.black, game.status]);

beforeEach(() => {
  gameManager.clear();
});

describe('createGameEligibility', () => {
  it('no game → allowed', () => {
    expect(() => createGameEligibility(undefined)).not.toThrow();
  });

  it('a waiting or an active game → 409 GAME_IN_PROGRESS with its id and status', () => {
    const waiting = gameManager.createGame(newPlayer(), 'white');
    expect(() => createGameEligibility(waiting)).toThrow(inProgress(waiting));

    const active = gameManager.joinAsPlayer(
      gameManager.createGame(newPlayer(), 'white').gameId,
      newPlayer(),
    );
    expect(() => createGameEligibility(active)).toThrow(inProgress(active));
  });
});

describe('joinGameEligibility, in order', () => {
  it('1. already a player in it → rejoin, whether it waits or is played', () => {
    const [alice, bob] = [newPlayer(), newPlayer()];
    const game = gameManager.createGame(alice, 'white');
    // The player's current game is this one: it must not block them.
    expect(joinGameEligibility(game, alice.playerId, game)).toEqual({ kind: 'rejoin' });

    gameManager.joinAsPlayer(game.gameId, bob);
    for (const player of [alice, bob]) {
      expect(joinGameEligibility(game, player.playerId, game)).toEqual({ kind: 'rejoin' });
    }
  });

  it('2. another game → 409 GAME_IN_PROGRESS, before the seats are looked at', () => {
    const alice = newPlayer();
    const mine = gameManager.createGame(alice, 'white');
    const open = gameManager.createGame(newPlayer(), 'white');
    const full = gameManager.joinAsPlayer(
      gameManager.createGame(newPlayer(), 'white').gameId,
      newPlayer(),
    );

    expect(() => joinGameEligibility(open, alice.playerId, mine)).toThrow(inProgress(mine));
    expect(() => joinGameEligibility(full, alice.playerId, mine)).toThrow(inProgress(mine));
  });

  it('3. both seats taken → 409 GAME_FULL', () => {
    const full = gameManager.joinAsPlayer(
      gameManager.createGame(newPlayer(), 'white').gameId,
      newPlayer(),
    );

    expect(() => joinGameEligibility(full, newPlayer().playerId, undefined)).toThrow(
      expect.objectContaining({ statusCode: 409, code: 'GAME_FULL' }),
    );
  });

  it('4. otherwise → the empty seat, whichever it is', () => {
    const asWhite = gameManager.createGame(newPlayer(), 'white');
    const asBlack = gameManager.createGame(newPlayer(), 'black');

    expect(joinGameEligibility(asWhite, newPlayer().playerId, undefined)).toEqual({
      kind: 'take-seat',
      color: 'black',
    });
    expect(joinGameEligibility(asBlack, newPlayer().playerId, undefined)).toEqual({
      kind: 'take-seat',
      color: 'white',
    });
  });

  it('changes nothing: the caller takes the seat', () => {
    const game = gameManager.createGame(newPlayer(), 'white');
    const before = seatsOf(game);

    joinGameEligibility(game, newPlayer().playerId, undefined);

    expect(seatsOf(game)).toBe(before);
  });
});

describe('watchGameEligibility (someone who is not a player in the game)', () => {
  it('no game of their own → allowed', () => {
    expect(() => watchGameEligibility(undefined)).not.toThrow();
  });

  it('a waiting or an active game of their own → 409 GAME_IN_PROGRESS pointing at it', () => {
    const waiting = gameManager.createGame(newPlayer(), 'white');
    expect(() => watchGameEligibility(waiting)).toThrow(inProgress(waiting));

    const active = gameManager.joinAsPlayer(
      gameManager.createGame(newPlayer(), 'white').gameId,
      newPlayer(),
    );
    expect(() => watchGameEligibility(active)).toThrow(inProgress(active));
  });
});
