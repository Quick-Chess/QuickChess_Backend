import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Chess } from 'chess.js';
import {
  WAITING_GAME_TTL_MS,
  acceptDraw,
  acceptRematch,
  cancelWaitingGame,
  clearGames,
  closeFinishedGame,
  createGame,
  declineDraw,
  declineRematch,
  getGame,
  joinGame,
  listCurrentGamesOf,
  makeMove,
  offerDraw,
  offerRematch,
  removeStaleWaitingGames,
  resign,
  syncPresence,
  getGameView,
} from '../../../src/services/games.service.js';
import { onGameRemoved, onGameUpdated } from '../../../src/services/game-events.js';
import {
  CREATOR_AWAY_TIMEOUT_MS,
  REMATCH_WINDOW_MS,
  type Player,
} from '../../../src/game/types.js';

/** A new player (the games service only needs an id and a name). */
const newPlayer = (): Player => {
  const playerId = randomUUID();
  return { playerId, name: `player-${playerId.slice(0, 4)}` };
};

beforeEach(() => {
  clearGames();
});

/** An active game: white = alice, black = bob. */
function activeGame(): { gameId: string; alice: Player; bob: Player } {
  const alice = newPlayer();
  const bob = newPlayer();
  const { gameId } = createGame(alice, 'white');
  joinGame(gameId, bob);
  return { gameId, alice, bob };
}

describe('makeMove', () => {
  it('a legal move updates the position, the move list and the turn', () => {
    const { gameId, alice } = activeGame();

    const game = makeMove(gameId, alice.playerId, { from: 'e2', to: 'e4' });

    expect(game.turn).toBe('black');
    // White's first move costs no time: the clock after it is still the full 10 minutes.
    expect(game.moves).toEqual([
      { color: 'white', from: 'e2', to: 'e4', san: 'e4', clockMsLeft: 600_000 },
    ]);
    expect(game.fen).toBe('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1');
  });

  it('players alternate', () => {
    const { gameId, alice, bob } = activeGame();

    makeMove(gameId, alice.playerId, { from: 'e2', to: 'e4' });
    makeMove(gameId, bob.playerId, { from: 'e7', to: 'e5' });
    const game = makeMove(gameId, alice.playerId, { from: 'g1', to: 'f3' });

    expect(game.moves.map((m) => m.san)).toEqual(['e4', 'e5', 'Nf3']);
    expect(game.turn).toBe('black');
  });

  it('emits a game update', () => {
    const { gameId, alice } = activeGame();
    const updates: string[] = [];
    const stop = onGameUpdated((game) => updates.push(game.fen));

    makeMove(gameId, alice.playerId, { from: 'd2', to: 'd4' });
    stop();

    expect(updates).toHaveLength(1);
  });

  it('unknown game â†’ GAME_NOT_FOUND', () => {
    const alice = newPlayer();
    expect(() => makeMove('ABCDEFGH', alice.playerId, { from: 'e2', to: 'e4' })).toThrow(
      expect.objectContaining({ code: 'GAME_NOT_FOUND' }),
    );
  });

  it('not a player â†’ NOT_A_PLAYER', () => {
    const { gameId } = activeGame();
    const mallory = newPlayer();
    expect(() => makeMove(gameId, mallory.playerId, { from: 'e2', to: 'e4' })).toThrow(
      expect.objectContaining({ code: 'NOT_A_PLAYER', statusCode: 403 }),
    );
  });

  it('game still waiting â†’ GAME_NOT_ACTIVE', () => {
    const alice = newPlayer();
    const { gameId } = createGame(alice, 'white');
    expect(() => makeMove(gameId, alice.playerId, { from: 'e2', to: 'e4' })).toThrow(
      expect.objectContaining({ code: 'GAME_NOT_ACTIVE', statusCode: 409 }),
    );
  });

  it("opponent's turn â†’ NOT_YOUR_TURN, nothing changes", () => {
    const { gameId, bob } = activeGame();
    expect(() => makeMove(gameId, bob.playerId, { from: 'e7', to: 'e5' })).toThrow(
      expect.objectContaining({ code: 'NOT_YOUR_TURN', statusCode: 409 }),
    );
    expect(getGame(gameId).moves).toEqual([]);
  });

  it('illegal move â†’ ILLEGAL_MOVE, nothing changes', () => {
    const { gameId, alice } = activeGame();
    expect(() => makeMove(gameId, alice.playerId, { from: 'e2', to: 'e5' })).toThrow(
      expect.objectContaining({ code: 'ILLEGAL_MOVE', statusCode: 400 }),
    );
    expect(getGame(gameId)).toMatchObject({ turn: 'white', moves: [] });
  });

  it('an illegal move mid-game leaves the board as it was: the right move still plays', () => {
    const { gameId, alice, bob } = activeGame();
    play(gameId, alice, bob, ['e2e4', 'e7e5']);

    expect(() => makeMove(gameId, alice.playerId, { from: 'e4', to: 'e6' })).toThrow(
      expect.objectContaining({ code: 'ILLEGAL_MOVE' }),
    );
    const game = makeMove(gameId, alice.playerId, { from: 'g1', to: 'f3' });

    expect(game.moves.map((m) => m.san)).toEqual(['e4', 'e5', 'Nf3']);
    expect(game.fen).toBe('rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2');
  });

  it('each game has its own board: moves in one game do not affect another', () => {
    const first = activeGame();
    const second = activeGame();

    makeMove(first.gameId, first.alice.playerId, { from: 'e2', to: 'e4' });
    // On a shared board e2 would now be empty.
    makeMove(second.gameId, second.alice.playerId, { from: 'e2', to: 'e4' });
    makeMove(first.gameId, first.bob.playerId, { from: 'e7', to: 'e5' });

    expect(getGame(first.gameId).moves.map((m) => m.san)).toEqual(['e4', 'e5']);
    expect(getGame(second.gameId).moves.map((m) => m.san)).toEqual(['e4']);
  });

  it('checking a move does not grow with game length: an illegal move after 300 plies takes under 10 ms', () => {
    const { gameId, alice, bob } = activeGame();
    play(gameId, alice, bob, buildLongGame(300));
    const mover = getGame(gameId).turn === 'white' ? alice : bob;
    const illegal = { from: 'a1', to: 'h8' }; // never legal: no piece moves like that

    const runs = 50;
    const start = performance.now();
    for (let i = 0; i < runs; i++) {
      expect(() => makeMove(gameId, mover.playerId, illegal)).toThrow(
        expect.objectContaining({ code: 'ILLEGAL_MOVE' }),
      );
    }
    const msPerMove = (performance.now() - start) / runs;

    // Replaying the game for every move (before GitHub issue #3) took about 30 ms here.
    // 10 ms: far below the old 30 ms, with room for a busy machine (the suite runs in parallel,
    // and the database tests run Postgres inside the test processes).
    expect(msPerMove).toBeLessThan(10);
    expect(getGame(gameId)).toMatchObject({ status: 'active', moves: { length: 300 } });
  });
});

/**
 * `plies` legal moves ("e2e4" style) that don't end the game and promote nothing, chosen by a
 * fixed-seed random generator so every run plays the same game. chess.js is used here only to
 * list the legal moves.
 */
function buildLongGame(plies: number): string[] {
  for (let seed = 1; ; seed++) {
    const random = createSeededRandom(seed);
    const chess = new Chess();
    const moves: string[] = [];
    while (moves.length < plies) {
      const candidates = chess
        .moves({ verbose: true })
        .filter((m) => !m.promotion)
        .sort(() => random() - 0.5);
      const next = candidates.find((m) => {
        chess.move(m);
        if (!chess.isGameOver()) return true;
        chess.undo();
        return false;
      });
      if (!next) break; // every move ends the game: try another seed
      moves.push(next.from + next.to);
    }
    if (moves.length === plies) return moves;
  }
}

/** mulberry32: a small random generator that gives the same numbers for the same seed. */
function createSeededRandom(seed: number): () => number {
  let state = seed;
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

describe('clocks', () => {
  // Fake timers: Date.now() and setTimeout are controlled by the test, so "10 minutes later"
  // takes no real time.
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  const TEN_MIN = 600_000;

  /** Active game where both first moves were played: white's clock is running. */
  function gameAfterFirstMoves() {
    const g = activeGame();
    makeMove(g.gameId, g.alice.playerId, { from: 'e2', to: 'e4' });
    makeMove(g.gameId, g.bob.playerId, { from: 'e7', to: 'e5' });
    return g;
  }

  /**
   * White to move with 90 s left on the clock (Black still has 10 min). Getting there takes
   * three White moves of 170 s each, under the 3-minute activity check; Black replies at once.
   */
  const LOW_WHITE_MS = 90_000;
  function gameWithLowWhiteClock() {
    const g = gameAfterFirstMoves();
    const moves: [white: string, black: string][] = [
      ['g1f3', 'b8c6'],
      ['f3g1', 'c6b8'],
      ['g1f3', 'b8c6'],
    ];
    for (const [white, black] of moves) {
      jest.advanceTimersByTime(170_000);
      makeMove(g.gameId, g.alice.playerId, { from: white.slice(0, 2), to: white.slice(2) });
      makeMove(g.gameId, g.bob.playerId, { from: black.slice(0, 2), to: black.slice(2) });
    }
    return g;
  }

  it("no clock runs before White's first move", () => {
    const { gameId } = activeGame();

    // (less than the 60 s opening-move limit, which would end the game)
    jest.advanceTimersByTime(30_000);

    expect(getGameView(getGame(gameId)).clock).toEqual({
      whiteMs: TEN_MIN,
      blackMs: TEN_MIN,
      running: null,
    });
  });

  it("White's first move costs nothing and starts Black's clock at once", () => {
    const { gameId, alice, bob } = activeGame();

    jest.advanceTimersByTime(30_000);
    makeMove(gameId, alice.playerId, { from: 'e2', to: 'e4' });
    jest.advanceTimersByTime(7_000);

    expect(getGameView(getGame(gameId)).clock).toEqual({
      whiteMs: TEN_MIN,
      blackMs: TEN_MIN - 7_000,
      running: 'black',
    });

    // Black's first move costs Black the time taken and starts White's clock.
    makeMove(gameId, bob.playerId, { from: 'e7', to: 'e5' });
    expect(getGameView(getGame(gameId)).clock).toEqual({
      whiteMs: TEN_MIN,
      blackMs: TEN_MIN - 7_000,
      running: 'white',
    });
  });

  it("after White's opening move Black has no 60 s limit; Black's clock runs at once", () => {
    const { gameId, alice } = activeGame();
    makeMove(gameId, alice.playerId, { from: 'e2', to: 'e4' });

    jest.advanceTimersByTime(90_000);
    expect(getGameView(getGame(gameId))).toMatchObject({
      status: 'active',
      firstMoveMsLeft: null,
      clock: { blackMs: TEN_MIN - 90_000, running: 'black' },
    });
  });

  it("a move stops the mover's clock and starts the opponent's", () => {
    const { gameId, alice, bob } = gameAfterFirstMoves();

    jest.advanceTimersByTime(5_000);
    makeMove(gameId, alice.playerId, { from: 'g1', to: 'f3' });
    jest.advanceTimersByTime(3_000);

    expect(getGameView(getGame(gameId)).clock).toEqual({
      whiteMs: TEN_MIN - 5_000,
      blackMs: TEN_MIN - 3_000,
      running: 'black',
    });

    makeMove(gameId, bob.playerId, { from: 'b8', to: 'c6' });
    expect(getGameView(getGame(gameId)).clock.running).toBe('white');
  });

  it('running out of time â†’ the opponent wins on time, and both players are told', () => {
    const { gameId, bob } = gameWithLowWhiteClock();
    const updates: string[] = [];
    const stop = onGameUpdated((game) => updates.push(game.status));

    jest.advanceTimersByTime(LOW_WHITE_MS);
    stop();

    const game = getGameView(getGame(gameId));
    expect(game).toMatchObject({
      status: 'finished',
      result: { winner: 'black', reason: 'timeout' },
      clock: { whiteMs: 0, blackMs: TEN_MIN, running: null },
    });
    expect(game.endedAt).toBeInstanceOf(Date);
    expect(updates).toEqual(['finished']);

    // No more moves.
    expect(() => makeMove(gameId, bob.playerId, { from: 'g8', to: 'e7' })).toThrow(
      expect.objectContaining({ code: 'GAME_OVER', statusCode: 409 }),
    );
  });

  it('one millisecond before the flag, the game is still on', () => {
    const { gameId } = gameWithLowWhiteClock();

    jest.advanceTimersByTime(LOW_WHITE_MS - 1);

    expect(getGame(gameId).status).toBe('active');
    expect(getGameView(getGame(gameId)).clock.whiteMs).toBe(1);
  });

  it('a move that arrives after time ran out (before the timer ran) is refused: GAME_OVER', () => {
    const { gameId, alice } = gameWithLowWhiteClock();

    // Move the clock past the flag without running timers, as if the timer were late.
    jest.setSystemTime(Date.now() + LOW_WHITE_MS + 500);

    expect(() => makeMove(gameId, alice.playerId, { from: 'd2', to: 'd4' })).toThrow(
      expect.objectContaining({ code: 'GAME_OVER' }),
    );
    expect(getGame(gameId).result).toEqual({ winner: 'black', reason: 'timeout' });
  });

  it("moving in time cancels the old flag timer (the mover doesn't lose later)", () => {
    const { gameId, alice } = gameWithLowWhiteClock();

    jest.advanceTimersByTime(LOW_WHITE_MS - 1_000);
    makeMove(gameId, alice.playerId, { from: 'd2', to: 'd4' }); // white: 1 s left, now stopped
    jest.advanceTimersByTime(5_000);

    expect(getGame(gameId).status).toBe('active');
    expect(getGameView(getGame(gameId)).clock).toMatchObject({ whiteMs: 1_000, running: 'black' });
  });
});

/** Play moves written like "e2e4", alternating white (alice) and black (bob) from White. */
function play(gameId: string, alice: Player, bob: Player, list: string[]): void {
  list.forEach((m, i) => {
    const player = i % 2 === 0 ? alice : bob;
    makeMove(gameId, player.playerId, { from: m.slice(0, 2), to: m.slice(2, 4) });
  });
}

describe('game endings by moves', () => {
  it('checkmate finishes the game: the mover wins, clocks stop, deadline cleared', () => {
    const { gameId, alice, bob } = activeGame();

    play(gameId, alice, bob, ['f2f3', 'e7e5', 'g2g4', 'd8h4']);

    const game = getGameView(getGame(gameId));
    expect(game).toMatchObject({
      status: 'finished',
      result: { winner: 'black', reason: 'checkmate' },
      clock: { running: null },
      firstMoveMsLeft: null,
      drawOffer: null,
    });
    expect(game.endedAt).toBeInstanceOf(Date);
  });

  it('threefold repetition finishes the game as a draw', () => {
    const { gameId, alice, bob } = activeGame();

    play(gameId, alice, bob, ['g1f3', 'g8f6', 'f3g1', 'f6g8', 'g1f3', 'g8f6', 'f3g1', 'f6g8']);

    expect(getGame(gameId)).toMatchObject({
      status: 'finished',
      result: { winner: null, reason: 'threefold_repetition' },
    });
  });

  it('a finished game refuses further moves with GAME_OVER', () => {
    const { gameId, alice, bob } = activeGame();
    play(gameId, alice, bob, ['f2f3', 'e7e5', 'g2g4', 'd8h4']);

    expect(() => makeMove(gameId, alice.playerId, { from: 'e2', to: 'e4' })).toThrow(
      expect.objectContaining({ code: 'GAME_OVER', statusCode: 409 }),
    );
  });
});

describe('resign', () => {
  it('the opponent wins by resignation, and both players are told', () => {
    const { gameId, alice, bob } = activeGame();
    play(gameId, alice, bob, ['e2e4', 'e7e5']);
    const updates: string[] = [];
    const stop = onGameUpdated((game) => updates.push(game.status));

    resign(gameId, bob.playerId);
    stop();

    expect(getGame(gameId)).toMatchObject({
      status: 'finished',
      result: { winner: 'white', reason: 'resignation' },
    });
    expect(updates).toEqual(['finished']);
  });

  it("works on the opponent's turn and before any move", () => {
    const { gameId, alice } = activeGame();

    resign(gameId, alice.playerId);

    expect(getGame(gameId).result).toEqual({ winner: 'black', reason: 'resignation' });
  });

  it('refused when not a player, before the game starts, or after it ended', () => {
    const { gameId, alice, bob } = activeGame();
    const mallory = newPlayer();
    expect(() => resign(gameId, mallory.playerId)).toThrow(
      expect.objectContaining({ code: 'NOT_A_PLAYER' }),
    );

    const waiting = createGame(alice, 'white');
    expect(() => resign(waiting.gameId, alice.playerId)).toThrow(
      expect.objectContaining({ code: 'GAME_NOT_ACTIVE' }),
    );

    resign(gameId, alice.playerId);
    expect(() => resign(gameId, bob.playerId)).toThrow(
      expect.objectContaining({ code: 'GAME_OVER' }),
    );
  });
});

describe('draw offers', () => {
  /** An active game after 1. e4 e5: white to move, draws allowed. */
  function openedGame(): { gameId: string; alice: Player; bob: Player } {
    const started = activeGame();
    play(started.gameId, started.alice, started.bob, ['e2e4', 'e7e5']);
    return started;
  }

  it('before the first move → DRAW_TOO_EARLY, no offer is made', () => {
    const { gameId, alice, bob } = activeGame();

    expect(() => offerDraw(gameId, alice.playerId)).toThrow(
      expect.objectContaining({ code: 'DRAW_TOO_EARLY', statusCode: 409 }),
    );
    expect(() => offerDraw(gameId, bob.playerId)).toThrow(
      expect.objectContaining({ code: 'DRAW_TOO_EARLY' }),
    );
    expect(getGame(gameId).drawOffer).toBeNull();
  });

  it("after White's first move either side may offer", () => {
    const { gameId, alice, bob } = activeGame();
    play(gameId, alice, bob, ['e2e4']);

    expect(offerDraw(gameId, bob.playerId).drawOffer).toBe('black');
  });

  it('offer → drawOffer is set; accept → draw_agreed', () => {
    const { gameId, alice, bob } = openedGame();

    expect(offerDraw(gameId, alice.playerId).drawOffer).toBe('white');
    const game = acceptDraw(gameId, bob.playerId);

    expect(game).toMatchObject({
      status: 'finished',
      result: { winner: null, reason: 'draw_agreed' },
      drawOffer: null,
    });
  });

  it('decline → offer cleared, game goes on', () => {
    const { gameId, alice, bob } = openedGame();
    offerDraw(gameId, alice.playerId);

    const game = declineDraw(gameId, bob.playerId);

    expect(game).toMatchObject({ status: 'active', drawOffer: null });
  });

  it('offering twice → DRAW_ALREADY_OFFERED', () => {
    const { gameId, alice } = openedGame();
    offerDraw(gameId, alice.playerId);

    expect(() => offerDraw(gameId, alice.playerId)).toThrow(
      expect.objectContaining({ code: 'DRAW_ALREADY_OFFERED', statusCode: 409 }),
    );
  });

  it('offering back when the opponent already offered = accepting', () => {
    const { gameId, alice, bob } = openedGame();
    offerDraw(gameId, alice.playerId);

    const game = offerDraw(gameId, bob.playerId);

    expect(game.result).toEqual({ winner: null, reason: 'draw_agreed' });
  });

  it('accept/decline without an offer from the opponent → NO_DRAW_OFFER', () => {
    const { gameId, alice } = openedGame();
    expect(() => acceptDraw(gameId, alice.playerId)).toThrow(
      expect.objectContaining({ code: 'NO_DRAW_OFFER' }),
    );
    expect(() => declineDraw(gameId, alice.playerId)).toThrow(
      expect.objectContaining({ code: 'NO_DRAW_OFFER' }),
    );

    // Your own offer can't be accepted by you.
    offerDraw(gameId, alice.playerId);
    expect(() => acceptDraw(gameId, alice.playerId)).toThrow(
      expect.objectContaining({ code: 'NO_DRAW_OFFER' }),
    );
  });

  it('the opponent moving instead of answering declines the offer', () => {
    const { gameId, alice, bob } = openedGame();
    makeMove(gameId, alice.playerId, { from: 'g1', to: 'f3' });

    offerDraw(gameId, alice.playerId); // white offers on black's turn
    makeMove(gameId, bob.playerId, { from: 'b8', to: 'c6' }); // black ignores it

    expect(getGame(gameId).drawOffer).toBeNull();
  });

  it("the offerer's own move withdraws the offer", () => {
    const { gameId, alice, bob } = openedGame();

    offerDraw(gameId, alice.playerId); // white offers on their own turn
    makeMove(gameId, alice.playerId, { from: 'g1', to: 'f3' }); // then moves

    expect(getGame(gameId).drawOffer).toBeNull();
    expect(() => acceptDraw(gameId, bob.playerId)).toThrow(
      expect.objectContaining({ code: 'NO_DRAW_OFFER' }),
    );
  });

  it('every offer change is sent to the players', () => {
    const { gameId, alice, bob } = openedGame();
    const offers: (string | null)[] = [];
    const stop = onGameUpdated((game) => offers.push(game.drawOffer));

    offerDraw(gameId, alice.playerId);
    declineDraw(gameId, bob.playerId);
    stop();

    expect(offers).toEqual(['white', null]);
  });
});

describe("White's opening move (60 seconds)", () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('joining starts a 60 s deadline for White', () => {
    const { gameId } = activeGame();

    jest.advanceTimersByTime(20_000);

    expect(getGameView(getGame(gameId)).firstMoveMsLeft).toBe(40_000);
  });

  it('White not moving in 60 s â†’ White loses, players told', () => {
    const { gameId } = activeGame();
    const updates: string[] = [];
    const stop = onGameUpdated((game) => updates.push(game.result?.reason ?? ''));

    jest.advanceTimersByTime(60_000);
    stop();

    expect(getGameView(getGame(gameId))).toMatchObject({
      status: 'finished',
      result: { winner: 'black', reason: 'no_first_move' },
      firstMoveMsLeft: null,
    });
    expect(updates).toEqual(['no_first_move']);
  });

  it("White's opening move ends the first-move limit (Black is not limited to 60 s)", () => {
    const { gameId, alice } = activeGame();

    jest.advanceTimersByTime(50_000);
    makeMove(gameId, alice.playerId, { from: 'e2', to: 'e4' });
    expect(getGameView(getGame(gameId)).firstMoveMsLeft).toBeNull();

    jest.advanceTimersByTime(120_000);
    expect(getGame(gameId).status).toBe('active');
  });

  it('after both first moves there is no first-move deadline (the activity check takes over)', () => {
    const { gameId, alice, bob } = activeGame();
    play(gameId, alice, bob, ['e2e4', 'e7e5']);

    expect(getGameView(getGame(gameId)).firstMoveMsLeft).toBeNull();
    jest.advanceTimersByTime(120_000);
    expect(getGame(gameId).status).toBe('active');
  });

  it('an action arriving after the deadline (before the timer ran) is refused: GAME_OVER', () => {
    const { gameId, alice } = activeGame();

    jest.setSystemTime(Date.now() + 60_500); // time passes, the timer has not run yet

    expect(() => makeMove(gameId, alice.playerId, { from: 'e2', to: 'e4' })).toThrow(
      expect.objectContaining({ code: 'GAME_OVER' }),
    );
    expect(getGame(gameId).result).toEqual({ winner: 'black', reason: 'no_first_move' });
  });

  it('a game that ended early leaves only the rematch window timer behind', () => {
    const { gameId, alice } = activeGame();

    resign(gameId, alice.playerId);

    expect(jest.getTimerCount()).toBe(1);
    expect(getGame(gameId).result?.reason).toBe('resignation');
  });
});

describe('rematch', () => {
  /** A finished game: alice (White) resigned. */
  function finishedGame() {
    const g = activeGame();
    resign(g.gameId, g.alice.playerId);
    return g;
  }

  it('offer â†’ accept: a new active game, same players, colors swapped', () => {
    const { gameId, alice, bob } = finishedGame();

    expect(offerRematch(gameId, alice.playerId).rematch.offeredBy).toBe('white');
    const old = acceptRematch(gameId, bob.playerId);

    const nextGameId = old.rematch.nextGameId!;
    expect(nextGameId).toEqual(expect.any(String));
    expect(old.rematch.offeredBy).toBeNull();
    expect(old.status).toBe('finished');
    // Players as browsers see them: the name, no id.
    expect(getGameView(getGame(nextGameId))).toMatchObject({
      status: 'active',
      moves: [],
      firstMoveMsLeft: expect.any(Number),
    });
    expect(getGameView(getGame(nextGameId)).white).toEqual({ name: bob.name });
    expect(getGameView(getGame(nextGameId)).black).toEqual({ name: alice.name });
    expect(getGame(nextGameId).white?.playerId).toBe(bob.playerId);
  });

  it("the rematch starts on a fresh board, not the finished game's", () => {
    const { gameId, alice, bob } = activeGame();
    play(gameId, alice, bob, ['e2e4', 'e7e5']);
    resign(gameId, alice.playerId);
    offerRematch(gameId, alice.playerId);
    const { nextGameId } = acceptRematch(gameId, bob.playerId).rematch;

    // Bob is White now; e2-e4 is legal only from the starting position.
    const game = makeMove(nextGameId!, bob.playerId, { from: 'e2', to: 'e4' });

    expect(game.moves.map((m) => m.san)).toEqual(['e4']);
  });

  it('both offering = accepting', () => {
    const { gameId, alice, bob } = finishedGame();
    offerRematch(gameId, alice.playerId);

    expect(offerRematch(gameId, bob.playerId).rematch.nextGameId).toEqual(expect.any(String));
  });

  it('once started, the finished game is gone: offering or accepting again → GAME_NOT_FOUND (no second game)', () => {
    const { gameId, alice, bob } = finishedGame();
    offerRematch(gameId, alice.playerId);
    const { rematch } = acceptRematch(gameId, bob.playerId);

    expect(rematch).toMatchObject({ nextGameId: expect.any(String), closed: true });
    expect(() => getGame(gameId)).toThrow(expect.objectContaining({ code: 'GAME_NOT_FOUND' }));
    expect(() => offerRematch(gameId, alice.playerId)).toThrow(
      expect.objectContaining({ code: 'GAME_NOT_FOUND' }),
    );
    expect(() => acceptRematch(gameId, alice.playerId)).toThrow(
      expect.objectContaining({ code: 'GAME_NOT_FOUND' }),
    );
    expect(listCurrentGamesOf(alice.playerId)).toHaveLength(1); // only the new game
  });

  it('decline â†’ declinedBy is set; a new offer clears it', () => {
    const { gameId, alice, bob } = finishedGame();
    offerRematch(gameId, alice.playerId);

    expect(declineRematch(gameId, bob.playerId).rematch).toEqual({
      offeredBy: null,
      declinedBy: 'black',
      nextGameId: null,
      closed: false,
    });
    expect(offerRematch(gameId, alice.playerId).rematch).toMatchObject({
      offeredBy: 'white',
      declinedBy: null,
    });
  });

  it('errors: offering twice, nothing to answer, game not over, not a player', () => {
    const { gameId, alice } = finishedGame();
    offerRematch(gameId, alice.playerId);
    expect(() => offerRematch(gameId, alice.playerId)).toThrow(
      expect.objectContaining({ code: 'REMATCH_ALREADY_OFFERED', statusCode: 409 }),
    );
    expect(() => acceptRematch(gameId, alice.playerId)).toThrow(
      expect.objectContaining({ code: 'NO_REMATCH_OFFER' }),
    );
    expect(() => declineRematch(gameId, alice.playerId)).toThrow(
      expect.objectContaining({ code: 'NO_REMATCH_OFFER' }),
    );
    expect(() => offerRematch(gameId, newPlayer().playerId)).toThrow(
      expect.objectContaining({ code: 'NOT_A_PLAYER' }),
    );

    const active = activeGame();
    expect(() => offerRematch(active.gameId, active.alice.playerId)).toThrow(
      expect.objectContaining({ code: 'GAME_NOT_FINISHED' }),
    );
  });
});

describe('rematch window (1 minute in memory after the game ends)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  /** A finished game: alice (White) resigned. */
  function finishedGame() {
    const g = activeGame();
    resign(g.gameId, g.alice.playerId);
    return g;
  }

  it('the game stays until the window ends, then is removed; the players get rematch.closed', () => {
    const { gameId } = finishedGame();
    const updates: { closed: boolean; inMemory: boolean }[] = [];
    const stop = onGameUpdated((game) =>
      updates.push({ closed: game.rematch.closed, inMemory: hasGame(game.gameId) }),
    );

    jest.advanceTimersByTime(REMATCH_WINDOW_MS - 1);
    expect(getGame(gameId).rematch.closed).toBe(false);

    jest.advanceTimersByTime(1);
    stop();

    expect(() => getGame(gameId)).toThrow(expect.objectContaining({ code: 'GAME_NOT_FOUND' }));
    expect(updates).toEqual([{ closed: true, inMemory: false }]);
  });

  it('an open rematch offer is dropped when the window closes', () => {
    const { gameId, alice } = finishedGame();
    offerRematch(gameId, alice.playerId);
    let last: { offeredBy: unknown; closed: boolean } | undefined;
    const stop = onGameUpdated((game) => (last = { ...game.rematch }));

    jest.advanceTimersByTime(REMATCH_WINDOW_MS);
    stop();

    expect(last).toMatchObject({ offeredBy: null, closed: true });
  });

  it('closeFinishedGame (a player left) ends the window early and cancels its timer', () => {
    const { gameId, alice } = finishedGame();
    const sent: boolean[] = [];
    const stop = onGameUpdated((game) => sent.push(game.rematch.closed));

    closeFinishedGame(gameId);
    stop();

    expect(sent).toEqual([true]);
    expect(() => offerRematch(gameId, alice.playerId)).toThrow(
      expect.objectContaining({ code: 'GAME_NOT_FOUND' }),
    );
    expect(jest.getTimerCount()).toBe(0);
    jest.advanceTimersByTime(REMATCH_WINDOW_MS); // the old timer must not fire again
  });

  it('closeFinishedGame ignores games that are not finished, or already gone', () => {
    const { gameId } = activeGame();
    const sent: unknown[] = [];
    const stop = onGameUpdated((game) => sent.push(game));

    closeFinishedGame(gameId);
    closeFinishedGame('ABCDEFGH');
    stop();

    expect(getGame(gameId).status).toBe('active');
    expect(sent).toEqual([]);
  });

  it('a rematch started inside the window is a normal game; only the old one is removed', () => {
    const { gameId, alice, bob } = finishedGame();
    offerRematch(gameId, alice.playerId);
    const nextGameId = acceptRematch(gameId, bob.playerId).rematch.nextGameId!;
    makeMove(nextGameId, bob.playerId, { from: 'e2', to: 'e4' }); // bob is White now

    jest.advanceTimersByTime(REMATCH_WINDOW_MS);

    expect(() => getGame(gameId)).toThrow(expect.objectContaining({ code: 'GAME_NOT_FOUND' }));
    expect(getGame(nextGameId).status).toBe('active');
  });

  it('clearGames cancels the window timers too', () => {
    finishedGame();

    clearGames();

    expect(jest.getTimerCount()).toBe(0);
  });
});

/** Whether the game is still in server memory. */
function hasGame(gameId: string): boolean {
  try {
    getGame(gameId);
    return true;
  } catch {
    return false;
  }
}

describe('a connected player who stops moving', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('is not ended early: only their clock running out ends the game (on time)', () => {
    const { gameId, alice } = activeGame();
    makeMove(gameId, alice.playerId, { from: 'e2', to: 'e4' });

    const TEN_MIN = 600_000;
    jest.advanceTimersByTime(TEN_MIN - 1); // Black thinks almost all of their 10 minutes
    expect(getGame(gameId).status).toBe('active');

    jest.advanceTimersByTime(1);
    expect(getGame(gameId).result).toEqual({ winner: 'white', reason: 'timeout' });
  });
});

describe('disconnects (syncPresence, 1 minute to come back)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  const both = { white: true, black: true };
  const blackGone = { white: true, black: false };

  /** e4 e5 played (so White's 60 s opening deadline is gone); White to move. */
  function gameAfterOpening() {
    const { gameId, alice, bob } = activeGame();
    play(gameId, alice, bob, ['e2e4', 'e7e5']);
    return getGame(gameId);
  }

  it('a player who goes away gets 60 s; reporting the same presence again changes nothing', () => {
    const game = gameAfterOpening();

    expect(syncPresence(game, both)).toBe(false);
    expect(syncPresence(game, blackGone)).toBe(true);
    expect(getGameView(game).disconnectMsLeft).toEqual({ white: null, black: 60_000 });
    expect(syncPresence(game, blackGone)).toBe(false);
  });

  it("not back within 60 s â†’ that player loses (disconnected), even on the opponent's turn", () => {
    const game = gameAfterOpening(); // White to move
    jest.advanceTimersByTime(10_000);
    syncPresence(game, blackGone);
    const updates: string[] = [];
    const stop = onGameUpdated((g) => updates.push(g.result?.reason ?? ''));

    jest.advanceTimersByTime(60_000);
    stop();

    expect(getGameView(game)).toMatchObject({
      status: 'finished',
      result: { winner: 'white', reason: 'disconnected' },
      disconnectMsLeft: { white: null, black: null },
    });
    expect(updates).toEqual(['disconnected']);
  });

  it('coming back in time cancels the countdown', () => {
    const game = gameAfterOpening();
    syncPresence(game, blackGone);
    jest.advanceTimersByTime(30_000);

    expect(syncPresence(game, both)).toBe(true);
    expect(getGameView(game).disconnectMsLeft).toEqual({ white: null, black: null });

    jest.advanceTimersByTime(40_000); // past the old deadline
    expect(game.status).toBe('active');
  });

  it('a deadline that already passed ends the game on the next sync', () => {
    const game = gameAfterOpening();
    syncPresence(game, blackGone);

    jest.setSystemTime(Date.now() + 60_500); // the timer has not run yet

    expect(syncPresence(game, both)).toBe(true);
    expect(game.result).toEqual({ winner: 'white', reason: 'disconnected' });
  });

  it('only for active games', () => {
    const alice = newPlayer();
    const waiting = createGame(alice, 'white');

    expect(syncPresence(waiting, { white: false, black: false })).toBe(false);
    expect(getGameView(waiting).disconnectMsLeft).toEqual({ white: null, black: null });
  });
});

describe('listCurrentGamesOf', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it("the player's games, newest first, with their color and opponent", () => {
    const alice = newPlayer();
    const bob = newPlayer();
    const first = createGame(alice, 'white');
    joinGame(first.gameId, bob);
    jest.advanceTimersByTime(1);
    const second = createGame(bob, 'white');
    jest.advanceTimersByTime(1);
    createGame(newPlayer(), 'white'); // someone else's

    const mine = listCurrentGamesOf(bob.playerId);

    expect(mine.map((g) => g.gameId)).toEqual([second.gameId, first.gameId]);
    expect(mine[1]).toMatchObject({
      status: 'active',
      yourColor: 'black',
      movesPlayed: 0,
    });
    expect(mine[1]!.opponent).toEqual({ name: alice.name }); // no id
    expect(mine[0]).toMatchObject({ status: 'waiting', yourColor: 'white', opponent: null });
  });

  it('at most `limit` games', () => {
    const alice = newPlayer();
    for (let i = 0; i < 4; i++) {
      createGame(alice, 'white');
      jest.advanceTimersByTime(1);
    }

    expect(listCurrentGamesOf(alice.playerId, 3)).toHaveLength(3);
  });

  it('a game whose deadline passed is finished first, so it is left out', () => {
    const { gameId, alice } = activeGame();
    jest.setSystemTime(Date.now() + 60_500); // White missed the opening move; no timer ran

    expect(listCurrentGamesOf(alice.playerId)).toEqual([]);
    expect(getGame(gameId).result).toEqual({ winner: 'black', reason: 'no_first_move' });
  });
});

describe('a waiting game whose creator is away (1 minute, then removed)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  const nobody = { white: false, black: false };
  const notFound = expect.objectContaining({ code: 'GAME_NOT_FOUND' });

  it('a creator who never connects: the game is removed 1 minute after creation', () => {
    const alice = newPlayer();
    const { gameId } = createGame(alice, 'white');

    jest.advanceTimersByTime(CREATOR_AWAY_TIMEOUT_MS - 1);
    expect(getGame(gameId).status).toBe('waiting');

    jest.advanceTimersByTime(1);
    expect(() => getGame(gameId)).toThrow(notFound);
    expect(() => joinGame(gameId, newPlayer())).toThrow(notFound);
  });

  it('while the creator is connected the game stays, however long', () => {
    const alice = newPlayer();
    const game = createGame(alice, 'black');

    expect(syncPresence(game, { white: false, black: true })).toBe(false); // nothing to send
    jest.advanceTimersByTime(10 * CREATOR_AWAY_TIMEOUT_MS);

    expect(getGame(game.gameId).status).toBe('waiting');
  });

  it('the creator leaving starts the minute; coming back in time cancels it', () => {
    const alice = newPlayer();
    const game = createGame(alice, 'white');
    const here = { white: true, black: false };
    syncPresence(game, here);

    jest.advanceTimersByTime(5 * 60_000);
    syncPresence(game, nobody);
    jest.advanceTimersByTime(30_000);
    syncPresence(game, here);
    jest.advanceTimersByTime(2 * CREATOR_AWAY_TIMEOUT_MS);
    expect(getGame(game.gameId).status).toBe('waiting');

    syncPresence(game, nobody);
    jest.advanceTimersByTime(CREATOR_AWAY_TIMEOUT_MS);
    expect(() => getGame(game.gameId)).toThrow(notFound);
  });

  it('reporting "away" again does not restart the minute', () => {
    const alice = newPlayer();
    const game = createGame(alice, 'white');

    jest.advanceTimersByTime(40_000);
    syncPresence(game, nobody);
    jest.advanceTimersByTime(20_000);

    expect(() => getGame(game.gameId)).toThrow(notFound);
  });

  it('a minute that has passed counts even before the timer runs', () => {
    const alice = newPlayer();
    const { gameId } = createGame(alice, 'white');
    jest.setSystemTime(Date.now() + CREATOR_AWAY_TIMEOUT_MS); // no timer has run

    expect(listCurrentGamesOf(alice.playerId)).toEqual([]);
    expect(() => getGame(gameId)).toThrow(notFound);
  });

  it('once someone joins, the rule is over: the game is active past the minute', () => {
    const { gameId, alice, bob } = activeGame();
    play(gameId, alice, bob, ['e2e4']);

    jest.advanceTimersByTime(2 * CREATOR_AWAY_TIMEOUT_MS);

    expect(getGame(gameId).status).toBe('active');
  });

  it('a rematch starts active, with no creator-away minute', () => {
    const { gameId, alice } = activeGame();
    resign(gameId, alice.playerId);
    offerRematch(gameId, alice.playerId);
    const old = acceptRematch(gameId, getGame(gameId).black!.playerId);
    const rematch = getGame(old.rematch.nextGameId!);

    expect(rematch).toMatchObject({ status: 'active', creatorAwayDeadline: null });
  });
});

describe('cancelWaitingGame', () => {
  it('the creator cancels before anyone joined → the game is gone', () => {
    const alice = newPlayer();
    const { gameId } = createGame(alice, 'white');

    cancelWaitingGame(gameId, alice.playerId);

    expect(() => getGame(gameId)).toThrow(expect.objectContaining({ code: 'GAME_NOT_FOUND' }));
    expect(() => joinGame(gameId, newPlayer())).toThrow(
      expect.objectContaining({ code: 'GAME_NOT_FOUND' }),
    );
    expect(listCurrentGamesOf(alice.playerId)).toEqual([]);
  });

  it('someone already joined → 409 GAME_NOT_WAITING, the game goes on', () => {
    const { gameId, alice, bob } = activeGame();

    for (const player of [alice, bob]) {
      expect(() => cancelWaitingGame(gameId, player.playerId)).toThrow(
        expect.objectContaining({ code: 'GAME_NOT_WAITING', statusCode: 409 }),
      );
    }
    expect(getGame(gameId).status).toBe('active');
  });

  it('not the creator → 403 NOT_A_PLAYER; unknown game → 404', () => {
    const { gameId } = createGame(newPlayer(), 'black');

    expect(() => cancelWaitingGame(gameId, newPlayer().playerId)).toThrow(
      expect.objectContaining({ code: 'NOT_A_PLAYER', statusCode: 403 }),
    );
    expect(() => cancelWaitingGame('ABCDEFGH', newPlayer().playerId)).toThrow(
      expect.objectContaining({ code: 'GAME_NOT_FOUND' }),
    );
    expect(getGame(gameId).status).toBe('waiting');
  });
});

describe('removeStaleWaitingGames', () => {
  it('finished games are not its job (the rematch window removes them)', () => {
    const { gameId, alice } = activeGame();
    resign(gameId, alice.playerId);

    removeStaleWaitingGames(Date.now() + 365 * 24 * 60 * 60 * 1000);

    expect(getGame(gameId).status).toBe('finished');
  });

  it('removes games nobody joined in time, keeps the rest', () => {
    const alice = newPlayer();
    const bob = newPlayer();
    const waiting = createGame(alice, 'white');
    const active = createGame(alice, 'white');
    joinGame(active.gameId, bob);

    const later = Date.now() + WAITING_GAME_TTL_MS + 1;
    const removed = removeStaleWaitingGames(later);

    expect(removed).toBe(1);
    expect(() => getGame(waiting.gameId)).toThrow('Game not found');
    expect(getGame(active.gameId).status).toBe('active');
  });

  it('keeps waiting games that are still young', () => {
    const alice = newPlayer();
    const game = createGame(alice, 'black');

    expect(removeStaleWaitingGames(Date.now() + WAITING_GAME_TTL_MS - 1000)).toBe(0);
    expect(getGame(game.gameId).status).toBe('waiting');
  });
});

// The WebSocket layer closes a game's connections on this event (GitHub issue #86).
describe('the game-removed event', () => {
  let events: string[];
  let stopListening: () => void;

  beforeEach(() => {
    jest.useFakeTimers();
    events = [];
    const stopUpdates = onGameUpdated((game) =>
      events.push(`updated ${game.gameId}${game.rematch.closed ? ' closed' : ''}`),
    );
    const stopRemovals = onGameRemoved((gameId) => events.push(`removed ${gameId}`));
    stopListening = () => {
      stopUpdates();
      stopRemovals();
    };
  });
  afterEach(() => {
    stopListening();
    jest.useRealTimers();
  });

  /** A finished game: alice (White) resigned. Events before this point are dropped. */
  function finishedGame() {
    const g = activeGame();
    resign(g.gameId, g.alice.playerId);
    events = [];
    return g;
  }

  it('a cancelled waiting game', () => {
    const alice = newPlayer();
    const { gameId } = createGame(alice, 'white');

    cancelWaitingGame(gameId, alice.playerId);

    expect(events).toEqual([`removed ${gameId}`]);
  });

  it('a waiting game whose creator was away for the minute', () => {
    const { gameId } = createGame(newPlayer(), 'white');

    jest.advanceTimersByTime(CREATOR_AWAY_TIMEOUT_MS);

    expect(events).toEqual([`removed ${gameId}`]);
  });

  it('the 4-hour cleanup: only the games it removes', () => {
    const stale = createGame(newPlayer(), 'white');
    syncPresence(stale, { white: true, black: false }); // creator still there: only the cleanup removes it
    const { gameId: activeId } = activeGame();
    events = [];

    removeStaleWaitingGames(Date.now() + WAITING_GAME_TTL_MS + 1);

    expect(events).toEqual([`removed ${stale.gameId}`]);
    expect(getGame(activeId).status).toBe('active');
  });

  it('the rematch window ending: after the last update', () => {
    const { gameId } = finishedGame();

    jest.advanceTimersByTime(REMATCH_WINDOW_MS);

    expect(events).toEqual([`updated ${gameId} closed`, `removed ${gameId}`]);
  });

  it('a player leaving the finished game (closeFinishedGame): after the last update', () => {
    const { gameId } = finishedGame();

    closeFinishedGame(gameId);

    expect(events).toEqual([`updated ${gameId} closed`, `removed ${gameId}`]);
  });

  it('a rematch: the old game is removed after the update with nextGameId; the new one stays', () => {
    const { gameId, alice, bob } = finishedGame();
    offerRematch(gameId, alice.playerId);
    events = [];
    let nextGameIdInUpdate: string | null = null;
    const stop = onGameUpdated((game) => (nextGameIdInUpdate = game.rematch.nextGameId));

    const nextGameId = acceptRematch(gameId, bob.playerId).rematch.nextGameId!;
    stop();

    expect(nextGameIdInUpdate).toBe(nextGameId);
    expect(events).toEqual([`updated ${gameId} closed`, `removed ${gameId}`]);
    expect(getGame(nextGameId).status).toBe('active');
  });

  it('not for games that stay in memory: joined, finished, or closeFinishedGame on an active one', () => {
    const { gameId, alice } = activeGame();
    closeFinishedGame(gameId);
    resign(gameId, alice.playerId); // finished: in memory for the rematch window

    expect(events.filter((event) => event.startsWith('removed'))).toEqual([]);
  });
});
