/**
 * Play (GitHub issue #242): pairing with whoever else is looking for a game.
 *
 *   gameManager.play(player)   a search waiting → its empty seat, the game starts for both
 *                              (several: one at random, playRandom);
 *                              none → a new search (public, random colour), PLAY_SEARCH_TIMEOUT_MS
 *   the search ends            matched; expired ('search_expired'); its page disconnects (at once,
 *                              once it had connected); cancelled (DELETE, as any waiting game)
 *   a search is its player's   404 GAME_NOT_FOUND to anyone else until it is matched
 */
import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { env } from '../../../src/config/env.js';
import { CREATOR_AWAY_TIMEOUT_MS, type Game, type Player } from '../../../src/game/types.js';
import { onGameRemoved, type GameRemovedReason } from '../../../src/services/game-events.js';
import { resolveBotStrength } from '../../../src/engine/index.js';
import { gameManager, getGameView, playRandom } from '../../../src/services/game-manager.js';

const newPlayer = (): Player => {
  const playerId = randomUUID();
  return { playerId, name: `player-${playerId.slice(0, 4)}` };
};

/** The seat the player is in. */
const seatOf = (game: Game, player: Player) =>
  game.white?.playerId === player.playerId ? 'white' : 'black';

/** Removal events, with their reason. */
function listenToRemovals() {
  const removed: { gameId: string; reason: GameRemovedReason }[] = [];
  const stop = onGameRemoved((gameId, reason) => removed.push({ gameId, reason }));
  return { removed, stop };
}

beforeEach(() => {
  gameManager.clear();
});
afterEach(() => {
  jest.useRealTimers();
  gameManager.clear();
});

describe('Play: pairing', () => {
  it('nobody is looking → a new search: waiting, public, a Play game, the time left to find one', () => {
    const alice = newPlayer();

    const game = gameManager.play(alice);

    expect(game.status).toBe('waiting');
    expect(game.visibility).toBe('public');
    expect(game.matchmaking).toBe(true);
    expect(game.bot).toBeNull();
    expect([game.white?.playerId, game.black?.playerId]).toContain(alice.playerId);
    const view = getGameView(game);
    expect(view.matchmaking).toBe(true);
    expect(view.searchMsLeft).toBeGreaterThan(env.PLAY_SEARCH_TIMEOUT_MS - 1_000);
    expect(view.searchMsLeft).toBeLessThanOrEqual(env.PLAY_SEARCH_TIMEOUT_MS);
  });

  it('the next player is matched into it: the game starts for both, no search left', () => {
    const alice = newPlayer();
    const bob = newPlayer();
    const search = gameManager.play(alice);

    const game = gameManager.play(bob);

    expect(game.gameId).toBe(search.gameId);
    expect(game.status).toBe('active');
    expect(seatOf(game, bob)).not.toBe(seatOf(game, alice));
    expect(game.white).not.toBeNull();
    expect(game.black).not.toBeNull();
    expect(game.searchDeadline).toBeNull();
    expect(getGameView(game).searchMsLeft).toBeNull();
    expect(game.matchmaking).toBe(true); // still a Play game, for its life
    expect(game.firstMoveDeadline).not.toBeNull(); // White's opening-move rule, as any game
  });

  it('a third player gets a new search, not the game being played', () => {
    const [alice, bob, carol] = [newPlayer(), newPlayer(), newPlayer()];
    const first = gameManager.play(alice);
    gameManager.play(bob);

    const third = gameManager.play(carol);

    expect(third.gameId).not.toBe(first.gameId);
    expect(third.status).toBe('waiting');
  });

  it('one search at a time: every second Play matches the waiting one, in turn', () => {
    const players = [newPlayer(), newPlayer(), newPlayer(), newPlayer()];

    const games = players.map((player) => gameManager.play(player));

    expect(games[1]!.gameId).toBe(games[0]!.gameId);
    expect(games[3]!.gameId).toBe(games[2]!.gameId);
    expect(games[2]!.gameId).not.toBe(games[0]!.gameId);
    expect(games.every((game) => game.status === 'active')).toBe(true);
  });

  it('Play again with your own search → 409 GAME_IN_PROGRESS with it (never matched with yourself)', () => {
    const alice = newPlayer();
    const search = gameManager.play(alice);

    expect(() => gameManager.play(alice)).toThrow(
      expect.objectContaining({
        statusCode: 409,
        code: 'GAME_IN_PROGRESS',
        details: { gameId: search.gameId, status: 'waiting' },
      }),
    );
  });

  it('a player with a game of their own (a private one) → 409 GAME_IN_PROGRESS', () => {
    const alice = newPlayer();
    gameManager.createGame(alice, 'white');

    expect(() => gameManager.play(alice)).toThrow(
      expect.objectContaining({ statusCode: 409, code: 'GAME_IN_PROGRESS' }),
    );
  });

  it('a player in a game against the computer → 409 GAME_IN_PROGRESS (one game at a time)', () => {
    const alice = newPlayer();
    gameManager.createBotGame(
      alice,
      'white',
      resolveBotStrength(
        { level: 1 },
        { eloRange: { min: 1320, max: 3190 }, maxMovetimeMs: 1_500 },
      ),
      null,
    );

    expect(() => gameManager.play(alice)).toThrow(
      expect.objectContaining({ statusCode: 409, code: 'GAME_IN_PROGRESS' }),
    );
  });

  it('the searcher can’t also create or join another game while searching (409)', () => {
    const alice = newPlayer();
    gameManager.play(alice);
    const invite = gameManager.createGame(newPlayer(), 'white');

    expect(() => gameManager.createGame(alice, 'white')).toThrow(
      expect.objectContaining({ code: 'GAME_IN_PROGRESS' }),
    );
    expect(() => gameManager.joinAsPlayer(invite.gameId, alice)).toThrow(
      expect.objectContaining({ code: 'GAME_IN_PROGRESS' }),
    );
  });

  it('the matched player was the only other searcher: the game counts as started once', () => {
    const before = gameManager.getLiveGameStats();
    gameManager.play(newPlayer());
    expect(gameManager.getLiveGameStats()).toMatchObject({ waiting: before.waiting + 1 });

    gameManager.play(newPlayer());

    expect(gameManager.getLiveGameStats()).toMatchObject({
      waiting: before.waiting,
      active: before.active + 1,
      publicGames: before.publicGames + 1,
      startedSinceServerStart: before.startedSinceServerStart + 1,
    });
  });

  it('a private game waiting for its friend is never matched by Play', () => {
    const alice = newPlayer();
    const invite = gameManager.createGame(alice, 'white');

    const game = gameManager.play(newPlayer());

    expect(game.gameId).not.toBe(invite.gameId);
    expect(invite.status).toBe('waiting');
    expect(invite.matchmaking).toBe(false);
    expect(getGameView(invite).searchMsLeft).toBeNull();
  });

  it('at MAX_LIVE_GAMES: a new search is refused (503), being matched into one still works', () => {
    const alice = newPlayer();
    const search = gameManager.play(alice);
    for (let i = 1; i < env.MAX_LIVE_GAMES; i++) gameManager.createGame(newPlayer(), 'white');

    expect(gameManager.play(newPlayer()).gameId).toBe(search.gameId);
    expect(() => gameManager.play(newPlayer())).toThrow(
      expect.objectContaining({ statusCode: 503, code: 'TOO_MANY_LIVE_GAMES' }),
    );
  });
});

describe('Play: several searches waiting → one at random', () => {
  /**
   * Several searches at once can't be made through play() (each Play matches the one waiting),
   * so the second and third are waiting games turned into searches, as play() would have made.
   */
  function searches(count: number): Game[] {
    const first = gameManager.play(newPlayer());
    const more = Array.from({ length: count - 1 }, () => {
      const game = gameManager.createGame(newPlayer(), 'random', 'public');
      Object.assign(game, { matchmaking: true, searchDeadline: first.searchDeadline });
      return game;
    });
    return [first, ...more];
  }

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('the pick decides which: index 2 of 3 → the third search is matched, the others still wait', () => {
    const [a, b, c] = searches(3);
    const pick = jest.spyOn(playRandom, 'index').mockReturnValue(2);

    const game = gameManager.play(newPlayer());

    expect(pick).toHaveBeenCalledWith(3);
    expect(game.gameId).toBe(c!.gameId);
    expect(c!.status).toBe('active');
    expect([a!.status, b!.status]).toEqual(['waiting', 'waiting']);
  });

  it('not by age: index 1 → the second search, while the oldest keeps waiting', () => {
    const [oldest, second] = searches(2);
    jest.spyOn(playRandom, 'index').mockReturnValue(1);

    expect(gameManager.play(newPlayer()).gameId).toBe(second!.gameId);
    expect(oldest!.status).toBe('waiting');
  });

  it('only live searches are counted: an expired one is removed, never picked', () => {
    jest.useFakeTimers({ now: Date.now(), doNotFake: ['nextTick', 'queueMicrotask'] });
    const [old, fresh] = searches(2);
    Object.assign(old!, { searchDeadline: Date.now() - 1 });
    const pick = jest.spyOn(playRandom, 'index');

    const game = gameManager.play(newPlayer());

    expect(pick).not.toHaveBeenCalled(); // one left: no pick needed
    expect(game.gameId).toBe(fresh!.gameId);
    expect(gameManager.findGame(old!.gameId)).toBeUndefined();
  });

  it('a private game waiting for its friend is never in the pick', () => {
    const [only] = searches(1);
    gameManager.createGame(newPlayer(), 'white', 'public');
    const pick = jest.spyOn(playRandom, 'index');

    expect(gameManager.play(newPlayer()).gameId).toBe(only!.gameId);
    expect(pick).not.toHaveBeenCalled();
  });

  it('the real pick spreads: over many rounds each of 3 searches is matched', () => {
    const matched = new Set<number>();
    for (let round = 0; round < 60 && matched.size < 3; round++) {
      gameManager.clear();
      const all = searches(3);
      const game = gameManager.play(newPlayer());
      matched.add(all.findIndex((s) => s.gameId === game.gameId));
    }
    expect([...matched].sort()).toEqual([0, 1, 2]);
  });
});

describe('Play: the search ends', () => {
  it('after PLAY_SEARCH_TIMEOUT_MS with nobody: removed with "search_expired"', () => {
    jest.useFakeTimers();
    const alice = newPlayer();
    const search = gameManager.play(alice);
    gameManager.updatePresence(search, { white: true, black: true }); // the page is there
    const { removed, stop } = listenToRemovals();

    jest.advanceTimersByTime(env.PLAY_SEARCH_TIMEOUT_MS - 1);
    expect(gameManager.findGame(search.gameId)).toBeDefined();
    jest.advanceTimersByTime(1);
    stop();

    expect(removed).toEqual([{ gameId: search.gameId, reason: 'search_expired' }]);
    expect(gameManager.findGame(search.gameId)).toBeUndefined();
    expect(gameManager.getCurrentGameSummary(alice.playerId)).toBeNull();
    // The next Play starts a new search.
    expect(gameManager.play(newPlayer()).gameId).not.toBe(search.gameId);
  });

  it('an expired search is never matched, even if its timer has not fired yet', () => {
    const alice = newPlayer();
    const search = gameManager.play(alice);
    search.searchDeadline = Date.now() - 1; // the deadline passed a moment ago

    const game = gameManager.play(newPlayer());

    expect(game.gameId).not.toBe(search.gameId);
    expect(gameManager.findGame(search.gameId)).toBeUndefined();
  });

  it('its page, once connected, goes away → removed at once (nobody is matched with an absent player)', () => {
    const alice = newPlayer();
    const search = gameManager.play(alice);
    const aliceSeat = seatOf(search, alice);
    const { removed, stop } = listenToRemovals();

    gameManager.updatePresence(search, {
      white: aliceSeat === 'white',
      black: aliceSeat === 'black',
    });
    expect(gameManager.findGame(search.gameId)).toBeDefined();
    gameManager.updatePresence(search, { white: false, black: false });
    stop();

    expect(removed).toEqual([{ gameId: search.gameId, reason: 'removed' }]);
    expect(gameManager.findGame(search.gameId)).toBeUndefined();
    expect(gameManager.play(newPlayer()).gameId).not.toBe(search.gameId);
  });

  it('before its page first connects, the usual minute applies (the page connects right after Play)', () => {
    jest.useFakeTimers();
    const search = gameManager.play(newPlayer());

    gameManager.updatePresence(search, { white: false, black: false });
    expect(gameManager.findGame(search.gameId)).toBeDefined();
    jest.advanceTimersByTime(CREATOR_AWAY_TIMEOUT_MS);
    expect(gameManager.findGame(search.gameId)).toBeUndefined();
  });

  it('cancelled by its player (DELETE /games/:id) like any waiting game', () => {
    const alice = newPlayer();
    const search = gameManager.play(alice);

    gameManager.cancelWaitingGame(search.gameId, alice.playerId);

    expect(gameManager.findGame(search.gameId)).toBeUndefined();
  });

  it('once matched, a disconnect is the usual away rule, not a removal', () => {
    const [alice, bob] = [newPlayer(), newPlayer()];
    gameManager.play(alice);
    const game = gameManager.play(bob);

    gameManager.updatePresence(game, { white: false, black: false });

    expect(gameManager.findGame(game.gameId)?.status).toBe('active');
    expect(game.disconnectDeadline.white).not.toBeNull();
  });
});

describe('Play: a search is only its player’s until matched', () => {
  it('anyone else gets 404 GAME_NOT_FOUND: no reading, joining, watching or connecting by its id', () => {
    const search = gameManager.play(newPlayer());
    const carol = newPlayer();
    const notFound = expect.objectContaining({ statusCode: 404, code: 'GAME_NOT_FOUND' });

    expect(() => gameManager.getAccess(search.gameId, carol.playerId)).toThrow(notFound);
    expect(() => gameManager.getSocketAccess(search.gameId, carol.playerId)).toThrow(notFound);
    expect(() => gameManager.joinAsPlayer(search.gameId, carol)).toThrow(notFound);
    expect(() => gameManager.requireWatchable(search.gameId, carol.playerId)).toThrow(notFound);
  });

  it('its own player sees it (a reload of the searching page)', () => {
    const alice = newPlayer();
    const search = gameManager.play(alice);

    expect(gameManager.getAccess(search.gameId, alice.playerId)).toMatchObject({ role: 'player' });
    expect(gameManager.getCurrentGameSummary(alice.playerId)).toMatchObject({
      gameId: search.gameId,
      status: 'waiting',
      matchmaking: true,
    });
  });

  it('account deletion sees the search (#232): it is refused while searching', () => {
    const alice = newPlayer();
    const search = gameManager.play(alice);

    expect(gameManager.findGameInMemoryOf(alice.playerId)).toEqual({
      gameId: search.gameId,
      status: 'waiting',
    });
  });

  it('once matched it is a public game: anyone else may watch it', () => {
    gameManager.play(newPlayer());
    const game = gameManager.play(newPlayer());

    expect(gameManager.getAccess(game.gameId, newPlayer().playerId)).toMatchObject({
      role: 'spectator',
    });
  });
});
