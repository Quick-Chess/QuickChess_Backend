import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { Chess } from 'chess.js';
import {
  GameManager,
  gameManager,
  WAITING_GAME_TTL_MS,
  getGameView,
} from '../../../src/services/game-manager.js';
import { onGameRemoved, onGameSaved, onGameUpdated } from '../../../src/services/game-events.js';
import { waitForGameSaves } from '../../../src/services/game-manager.js';
import { memoryGamesRepository } from '../../support/memory-repositories.js';
import { CREATOR_AWAY_TIMEOUT_MS, type Player } from '../../../src/game/types.js';

/** A new player (the games service only needs an id and a name). */
const newPlayer = (): Player => {
  const playerId = randomUUID();
  return { playerId, name: `player-${playerId.slice(0, 4)}` };
};

beforeEach(() => {
  gameManager.clear();
});

/** An active game: white = alice, black = bob. */
function activeGame(): { gameId: string; alice: Player; bob: Player } {
  const alice = newPlayer();
  const bob = newPlayer();
  const { gameId } = gameManager.createGame(alice, 'white');
  gameManager.joinAsPlayer(gameId, bob);
  return { gameId, alice, bob };
}

describe('makeMove', () => {
  it('a legal move updates the position, the move list and the turn', () => {
    const { gameId, alice } = activeGame();

    const game = gameManager.makeMove(gameId, alice.playerId, { from: 'e2', to: 'e4' });

    expect(game.turn).toBe('black');
    // White's first move costs no time: the clock after it is still the full 10 minutes.
    expect(game.moves).toEqual([
      { color: 'white', from: 'e2', to: 'e4', san: 'e4', clockMsLeft: 600_000 },
    ]);
    expect(game.fen).toBe('rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1');
  });

  it('players alternate', () => {
    const { gameId, alice, bob } = activeGame();

    gameManager.makeMove(gameId, alice.playerId, { from: 'e2', to: 'e4' });
    gameManager.makeMove(gameId, bob.playerId, { from: 'e7', to: 'e5' });
    const game = gameManager.makeMove(gameId, alice.playerId, { from: 'g1', to: 'f3' });

    expect(game.moves.map((m) => m.san)).toEqual(['e4', 'e5', 'Nf3']);
    expect(game.turn).toBe('black');
  });

  it('emits a game update', () => {
    const { gameId, alice } = activeGame();
    const updates: string[] = [];
    const stop = onGameUpdated((game) => updates.push(game.fen));

    gameManager.makeMove(gameId, alice.playerId, { from: 'd2', to: 'd4' });
    stop();

    expect(updates).toHaveLength(1);
  });

  it('unknown game â†’ GAME_NOT_FOUND', () => {
    const alice = newPlayer();
    expect(() =>
      gameManager.makeMove('ABCDEFGH', alice.playerId, { from: 'e2', to: 'e4' }),
    ).toThrow(expect.objectContaining({ code: 'GAME_NOT_FOUND' }));
  });

  it('not a player → 404 GAME_NOT_FOUND, as for no such game (#188)', () => {
    const { gameId } = activeGame();
    const mallory = newPlayer();
    expect(() => gameManager.makeMove(gameId, mallory.playerId, { from: 'e2', to: 'e4' })).toThrow(
      expect.objectContaining({ code: 'GAME_NOT_FOUND', statusCode: 404 }),
    );
  });

  it('game still waiting â†’ GAME_NOT_ACTIVE', () => {
    const alice = newPlayer();
    const { gameId } = gameManager.createGame(alice, 'white');
    expect(() => gameManager.makeMove(gameId, alice.playerId, { from: 'e2', to: 'e4' })).toThrow(
      expect.objectContaining({ code: 'GAME_NOT_ACTIVE', statusCode: 409 }),
    );
  });

  it("opponent's turn â†’ NOT_YOUR_TURN, nothing changes", () => {
    const { gameId, bob } = activeGame();
    expect(() => gameManager.makeMove(gameId, bob.playerId, { from: 'e7', to: 'e5' })).toThrow(
      expect.objectContaining({ code: 'NOT_YOUR_TURN', statusCode: 409 }),
    );
    expect(gameManager.getGame(gameId).moves).toEqual([]);
  });

  it('illegal move â†’ ILLEGAL_MOVE, nothing changes', () => {
    const { gameId, alice } = activeGame();
    expect(() => gameManager.makeMove(gameId, alice.playerId, { from: 'e2', to: 'e5' })).toThrow(
      expect.objectContaining({ code: 'ILLEGAL_MOVE', statusCode: 400 }),
    );
    expect(gameManager.getGame(gameId)).toMatchObject({ turn: 'white', moves: [] });
  });

  it('an illegal move mid-game leaves the board as it was: the right move still plays', () => {
    const { gameId, alice, bob } = activeGame();
    play(gameId, alice, bob, ['e2e4', 'e7e5']);

    expect(() => gameManager.makeMove(gameId, alice.playerId, { from: 'e4', to: 'e6' })).toThrow(
      expect.objectContaining({ code: 'ILLEGAL_MOVE' }),
    );
    const game = gameManager.makeMove(gameId, alice.playerId, { from: 'g1', to: 'f3' });

    expect(game.moves.map((m) => m.san)).toEqual(['e4', 'e5', 'Nf3']);
    expect(game.fen).toBe('rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2');
  });

  it('each game has its own board: moves in one game do not affect another', () => {
    const first = activeGame();
    const second = activeGame();

    gameManager.makeMove(first.gameId, first.alice.playerId, { from: 'e2', to: 'e4' });
    // On a shared board e2 would now be empty.
    gameManager.makeMove(second.gameId, second.alice.playerId, { from: 'e2', to: 'e4' });
    gameManager.makeMove(first.gameId, first.bob.playerId, { from: 'e7', to: 'e5' });

    expect(gameManager.getGame(first.gameId).moves.map((m) => m.san)).toEqual(['e4', 'e5']);
    expect(gameManager.getGame(second.gameId).moves.map((m) => m.san)).toEqual(['e4']);
  });

  it('checking a move does not grow with game length: an illegal move after 300 plies takes under 10 ms', () => {
    const { gameId, alice, bob } = activeGame();
    play(gameId, alice, bob, buildLongGame(300));
    const mover = gameManager.getGame(gameId).turn === 'white' ? alice : bob;
    const illegal = { from: 'a1', to: 'h8' }; // never legal: no piece moves like that

    const runs = 50;
    const start = performance.now();
    for (let i = 0; i < runs; i++) {
      expect(() => gameManager.makeMove(gameId, mover.playerId, illegal)).toThrow(
        expect.objectContaining({ code: 'ILLEGAL_MOVE' }),
      );
    }
    const msPerMove = (performance.now() - start) / runs;

    // Replaying the game for every move (before GitHub issue #3) took about 30 ms here.
    // 10 ms: far below the old 30 ms, with room for a busy machine (the suite runs in parallel,
    // and the database tests run Postgres inside the test processes).
    expect(msPerMove).toBeLessThan(10);
    expect(gameManager.getGame(gameId)).toMatchObject({ status: 'active', moves: { length: 300 } });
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
    gameManager.makeMove(g.gameId, g.alice.playerId, { from: 'e2', to: 'e4' });
    gameManager.makeMove(g.gameId, g.bob.playerId, { from: 'e7', to: 'e5' });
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
      gameManager.makeMove(g.gameId, g.alice.playerId, {
        from: white.slice(0, 2),
        to: white.slice(2),
      });
      gameManager.makeMove(g.gameId, g.bob.playerId, {
        from: black.slice(0, 2),
        to: black.slice(2),
      });
    }
    return g;
  }

  it("no clock runs before White's first move", () => {
    const { gameId } = activeGame();

    // (less than the 60 s opening-move limit, which would end the game)
    jest.advanceTimersByTime(30_000);

    expect(getGameView(gameManager.getGame(gameId)).clock).toEqual({
      whiteMs: TEN_MIN,
      blackMs: TEN_MIN,
      running: null,
    });
  });

  it("White's first move costs nothing and starts Black's clock at once", () => {
    const { gameId, alice, bob } = activeGame();

    jest.advanceTimersByTime(30_000);
    gameManager.makeMove(gameId, alice.playerId, { from: 'e2', to: 'e4' });
    jest.advanceTimersByTime(7_000);

    expect(getGameView(gameManager.getGame(gameId)).clock).toEqual({
      whiteMs: TEN_MIN,
      blackMs: TEN_MIN - 7_000,
      running: 'black',
    });

    // Black's first move costs Black the time taken and starts White's clock.
    gameManager.makeMove(gameId, bob.playerId, { from: 'e7', to: 'e5' });
    expect(getGameView(gameManager.getGame(gameId)).clock).toEqual({
      whiteMs: TEN_MIN,
      blackMs: TEN_MIN - 7_000,
      running: 'white',
    });
  });

  it("after White's opening move Black has no 60 s limit; Black's clock runs at once", () => {
    const { gameId, alice } = activeGame();
    gameManager.makeMove(gameId, alice.playerId, { from: 'e2', to: 'e4' });

    jest.advanceTimersByTime(90_000);
    expect(getGameView(gameManager.getGame(gameId))).toMatchObject({
      status: 'active',
      firstMoveMsLeft: null,
      clock: { blackMs: TEN_MIN - 90_000, running: 'black' },
    });
  });

  it("a move stops the mover's clock and starts the opponent's", () => {
    const { gameId, alice, bob } = gameAfterFirstMoves();

    jest.advanceTimersByTime(5_000);
    gameManager.makeMove(gameId, alice.playerId, { from: 'g1', to: 'f3' });
    jest.advanceTimersByTime(3_000);

    expect(getGameView(gameManager.getGame(gameId)).clock).toEqual({
      whiteMs: TEN_MIN - 5_000,
      blackMs: TEN_MIN - 3_000,
      running: 'black',
    });

    gameManager.makeMove(gameId, bob.playerId, { from: 'b8', to: 'c6' });
    expect(getGameView(gameManager.getGame(gameId)).clock.running).toBe('white');
  });

  it('running out of time â†’ the opponent wins on time, and both players are told', () => {
    const { gameId, bob } = gameWithLowWhiteClock();
    const live = gameManager.getGame(gameId); // read now: a finished game leaves memory once saved
    const updates: string[] = [];
    const stop = onGameUpdated((game) => updates.push(game.status));

    jest.advanceTimersByTime(LOW_WHITE_MS);
    stop();

    const game = getGameView(live);
    expect(game).toMatchObject({
      status: 'finished',
      result: { winner: 'black', reason: 'timeout' },
      clock: { whiteMs: 0, blackMs: TEN_MIN, running: null },
    });
    expect(game.endedAt).toBeInstanceOf(Date);
    expect(updates).toEqual(['finished']);

    // No more moves: the game is over (and leaves memory once saved, #221).
    expect(() => gameManager.makeMove(gameId, bob.playerId, { from: 'g8', to: 'e7' })).toThrow(
      expect.objectContaining({ code: 'GAME_OVER', statusCode: 409 }),
    );
  });

  it('one millisecond before the flag, the game is still on', () => {
    const { gameId } = gameWithLowWhiteClock();

    jest.advanceTimersByTime(LOW_WHITE_MS - 1);

    expect(gameManager.getGame(gameId).status).toBe('active');
    expect(getGameView(gameManager.getGame(gameId)).clock.whiteMs).toBe(1);
  });

  it('a move that arrives after time ran out (before the timer ran) is refused: GAME_OVER', () => {
    const { gameId, alice } = gameWithLowWhiteClock();
    const game = gameManager.getGame(gameId);

    // Move the clock past the flag without running timers, as if the timer were late.
    jest.setSystemTime(Date.now() + LOW_WHITE_MS + 500);

    expect(() => gameManager.makeMove(gameId, alice.playerId, { from: 'd2', to: 'd4' })).toThrow(
      expect.objectContaining({ code: 'GAME_OVER' }),
    );
    expect(game.result).toEqual({ winner: 'black', reason: 'timeout' });
  });

  it("moving in time cancels the old flag timer (the mover doesn't lose later)", () => {
    const { gameId, alice } = gameWithLowWhiteClock();

    jest.advanceTimersByTime(LOW_WHITE_MS - 1_000);
    gameManager.makeMove(gameId, alice.playerId, { from: 'd2', to: 'd4' }); // white: 1 s left, now stopped
    jest.advanceTimersByTime(5_000);

    expect(gameManager.getGame(gameId).status).toBe('active');
    expect(getGameView(gameManager.getGame(gameId)).clock).toMatchObject({
      whiteMs: 1_000,
      running: 'black',
    });
  });
});

/** Play moves written like "e2e4", alternating white (alice) and black (bob) from White. */
function play(gameId: string, alice: Player, bob: Player, list: string[]): void {
  list.forEach((m, i) => {
    const player = i % 2 === 0 ? alice : bob;
    gameManager.makeMove(gameId, player.playerId, { from: m.slice(0, 2), to: m.slice(2, 4) });
  });
}

describe('game endings by moves', () => {
  it('checkmate finishes the game: the mover wins, clocks stop, deadline cleared', () => {
    const { gameId, alice, bob } = activeGame();
    const live = gameManager.getGame(gameId);

    play(gameId, alice, bob, ['f2f3', 'e7e5', 'g2g4', 'd8h4']);

    const game = getGameView(live);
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
    const game = gameManager.getGame(gameId);

    play(gameId, alice, bob, ['g1f3', 'g8f6', 'f3g1', 'f6g8', 'g1f3', 'g8f6', 'f3g1', 'f6g8']);

    expect(game).toMatchObject({
      status: 'finished',
      result: { winner: null, reason: 'threefold_repetition' },
    });
  });

  it('a finished game refuses further moves: GAME_OVER while saved, then GAME_NOT_FOUND (#221)', async () => {
    const { gameId, alice, bob } = activeGame();
    play(gameId, alice, bob, ['f2f3', 'e7e5', 'g2g4', 'd8h4']);

    expect(() => gameManager.makeMove(gameId, alice.playerId, { from: 'e2', to: 'e4' })).toThrow(
      expect.objectContaining({ code: 'GAME_OVER', statusCode: 409 }),
    );
    await waitForGameSaves();
    expect(() => gameManager.makeMove(gameId, alice.playerId, { from: 'e2', to: 'e4' })).toThrow(
      expect.objectContaining({ code: 'GAME_NOT_FOUND', statusCode: 404 }),
    );
  });
});

describe('resign', () => {
  it('the opponent wins by resignation, and both players are told', () => {
    const { gameId, alice, bob } = activeGame();
    play(gameId, alice, bob, ['e2e4', 'e7e5']);
    const updates: string[] = [];
    const stop = onGameUpdated((game) => updates.push(game.status));

    const game = gameManager.resign(gameId, bob.playerId);
    stop();

    expect(game).toMatchObject({
      status: 'finished',
      result: { winner: 'white', reason: 'resignation' },
    });
    expect(updates).toEqual(['finished']);
  });

  it("works on the opponent's turn and before any move", () => {
    const { gameId, alice } = activeGame();

    expect(gameManager.resign(gameId, alice.playerId).result).toEqual({
      winner: 'black',
      reason: 'resignation',
    });
  });

  it('refused when not a player, before the game starts, or after it ended', async () => {
    const { gameId, alice, bob } = activeGame();
    const mallory = newPlayer();
    expect(() => gameManager.resign(gameId, mallory.playerId)).toThrow(
      expect.objectContaining({ code: 'GAME_NOT_FOUND' }),
    );

    const carol = newPlayer(); // one game per player (#175): a waiting game of someone else's
    const waiting = gameManager.createGame(carol, 'white');
    expect(() => gameManager.resign(waiting.gameId, carol.playerId)).toThrow(
      expect.objectContaining({ code: 'GAME_NOT_ACTIVE' }),
    );

    gameManager.resign(gameId, alice.playerId);
    // While the game is saved: over. Then it has left memory (#221).
    expect(() => gameManager.resign(gameId, bob.playerId)).toThrow(
      expect.objectContaining({ code: 'GAME_OVER' }),
    );
    await waitForGameSaves();
    expect(() => gameManager.resign(gameId, bob.playerId)).toThrow(
      expect.objectContaining({ code: 'GAME_NOT_FOUND' }),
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

    expect(() => gameManager.offerDraw(gameId, alice.playerId)).toThrow(
      expect.objectContaining({ code: 'DRAW_TOO_EARLY', statusCode: 409 }),
    );
    expect(() => gameManager.offerDraw(gameId, bob.playerId)).toThrow(
      expect.objectContaining({ code: 'DRAW_TOO_EARLY' }),
    );
    expect(gameManager.getGame(gameId).drawOffer).toBeNull();
  });

  it("after White's first move either side may offer", () => {
    const { gameId, alice, bob } = activeGame();
    play(gameId, alice, bob, ['e2e4']);

    expect(gameManager.offerDraw(gameId, bob.playerId).drawOffer).toBe('black');
  });

  it('offer → drawOffer is set; accept → draw_agreed', () => {
    const { gameId, alice, bob } = openedGame();

    expect(gameManager.offerDraw(gameId, alice.playerId).drawOffer).toBe('white');
    const game = gameManager.acceptDraw(gameId, bob.playerId);

    expect(game).toMatchObject({
      status: 'finished',
      result: { winner: null, reason: 'draw_agreed' },
      drawOffer: null,
    });
  });

  it('decline → offer cleared, game goes on', () => {
    const { gameId, alice, bob } = openedGame();
    gameManager.offerDraw(gameId, alice.playerId);

    const game = gameManager.declineDraw(gameId, bob.playerId);

    expect(game).toMatchObject({ status: 'active', drawOffer: null });
  });

  it('offering twice → DRAW_ALREADY_OFFERED', () => {
    const { gameId, alice } = openedGame();
    gameManager.offerDraw(gameId, alice.playerId);

    expect(() => gameManager.offerDraw(gameId, alice.playerId)).toThrow(
      expect.objectContaining({ code: 'DRAW_ALREADY_OFFERED', statusCode: 409 }),
    );
  });

  it('offering back when the opponent already offered = accepting', () => {
    const { gameId, alice, bob } = openedGame();
    gameManager.offerDraw(gameId, alice.playerId);

    const game = gameManager.offerDraw(gameId, bob.playerId);

    expect(game.result).toEqual({ winner: null, reason: 'draw_agreed' });
  });

  it('accept/decline without an offer from the opponent → NO_DRAW_OFFER', () => {
    const { gameId, alice } = openedGame();
    expect(() => gameManager.acceptDraw(gameId, alice.playerId)).toThrow(
      expect.objectContaining({ code: 'NO_DRAW_OFFER' }),
    );
    expect(() => gameManager.declineDraw(gameId, alice.playerId)).toThrow(
      expect.objectContaining({ code: 'NO_DRAW_OFFER' }),
    );

    // Your own offer can't be accepted by you.
    gameManager.offerDraw(gameId, alice.playerId);
    expect(() => gameManager.acceptDraw(gameId, alice.playerId)).toThrow(
      expect.objectContaining({ code: 'NO_DRAW_OFFER' }),
    );
  });

  it('the opponent moving instead of answering declines the offer', () => {
    const { gameId, alice, bob } = openedGame();
    gameManager.makeMove(gameId, alice.playerId, { from: 'g1', to: 'f3' });

    gameManager.offerDraw(gameId, alice.playerId); // white offers on black's turn
    gameManager.makeMove(gameId, bob.playerId, { from: 'b8', to: 'c6' }); // black ignores it

    expect(gameManager.getGame(gameId).drawOffer).toBeNull();
  });

  it("the offerer's own move withdraws the offer", () => {
    const { gameId, alice, bob } = openedGame();

    gameManager.offerDraw(gameId, alice.playerId); // white offers on their own turn
    gameManager.makeMove(gameId, alice.playerId, { from: 'g1', to: 'f3' }); // then moves

    expect(gameManager.getGame(gameId).drawOffer).toBeNull();
    expect(() => gameManager.acceptDraw(gameId, bob.playerId)).toThrow(
      expect.objectContaining({ code: 'NO_DRAW_OFFER' }),
    );
  });

  it('every offer change is sent to the players', () => {
    const { gameId, alice, bob } = openedGame();
    const offers: (string | null)[] = [];
    const stop = onGameUpdated((game) => offers.push(game.drawOffer));

    gameManager.offerDraw(gameId, alice.playerId);
    gameManager.declineDraw(gameId, bob.playerId);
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

    expect(getGameView(gameManager.getGame(gameId)).firstMoveMsLeft).toBe(40_000);
  });

  it('White not moving in 60 s â†’ White loses, players told', () => {
    const { gameId } = activeGame();
    const live = gameManager.getGame(gameId);
    const updates: string[] = [];
    const stop = onGameUpdated((game) => updates.push(game.result?.reason ?? ''));

    jest.advanceTimersByTime(60_000);
    stop();

    expect(getGameView(live)).toMatchObject({
      status: 'finished',
      result: { winner: 'black', reason: 'no_first_move' },
      firstMoveMsLeft: null,
    });
    expect(updates).toEqual(['no_first_move']);
  });

  it("White's opening move ends the first-move limit (Black is not limited to 60 s)", () => {
    const { gameId, alice } = activeGame();

    jest.advanceTimersByTime(50_000);
    gameManager.makeMove(gameId, alice.playerId, { from: 'e2', to: 'e4' });
    expect(getGameView(gameManager.getGame(gameId)).firstMoveMsLeft).toBeNull();

    jest.advanceTimersByTime(120_000);
    expect(gameManager.getGame(gameId).status).toBe('active');
  });

  it('after both first moves there is no first-move deadline (the activity check takes over)', () => {
    const { gameId, alice, bob } = activeGame();
    play(gameId, alice, bob, ['e2e4', 'e7e5']);

    expect(getGameView(gameManager.getGame(gameId)).firstMoveMsLeft).toBeNull();
    jest.advanceTimersByTime(120_000);
    expect(gameManager.getGame(gameId).status).toBe('active');
  });

  it('an action arriving after the deadline (before the timer ran) is refused: GAME_OVER', () => {
    const { gameId, alice } = activeGame();
    const game = gameManager.getGame(gameId);

    jest.setSystemTime(Date.now() + 60_500); // time passes, the timer has not run yet

    expect(() => gameManager.makeMove(gameId, alice.playerId, { from: 'e2', to: 'e4' })).toThrow(
      expect.objectContaining({ code: 'GAME_OVER' }),
    );
    expect(game.result).toEqual({ winner: 'black', reason: 'no_first_move' });
  });

  it('a game that ended early leaves no deadline timer behind', () => {
    const { gameId, alice } = activeGame();

    const game = gameManager.resign(gameId, alice.playerId);

    expect(game.result?.reason).toBe('resignation');
    expect(jest.getTimerCount()).toBe(0); // the save that follows needs no timer (#221)
  });
});

describe('the end of a game: result, save, save status, out of memory (GitHub issues #177, #221)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
    jest.restoreAllMocks();
  });

  /** Ends the game one way; returns what the call returned (the finished game). */
  const endings: [string, (g: ReturnType<typeof activeGame>) => void][] = [
    ['resignation', (g) => gameManager.resign(g.gameId, g.alice.playerId)],
    ['checkmate', (g) => play(g.gameId, g.alice, g.bob, ['f2f3', 'e7e5', 'g2g4', 'd8h4'])],
    [
      'draw agreed',
      (g) => {
        play(g.gameId, g.alice, g.bob, ['e2e4', 'e7e5', 'g1f3', 'b8c6']);
        gameManager.offerDraw(g.gameId, g.alice.playerId);
        gameManager.acceptDraw(g.gameId, g.bob.playerId);
      },
    ],
    [
      'timeout',
      (g) => {
        play(g.gameId, g.alice, g.bob, ['e2e4']);
        jest.advanceTimersByTime(10 * 60 * 1000); // black's clock runs out
      },
    ],
    [
      'a player away for a minute',
      (g) => {
        play(g.gameId, g.alice, g.bob, ['e2e4']);
        gameManager.updatePresence(gameManager.getGame(g.gameId), { white: true, black: false });
        jest.advanceTimersByTime(60_000);
      },
    ],
  ];

  it.each(endings)(
    '%s: the result, then the save, the save status, out of memory, game-removed',
    async (_, end) => {
      const g = activeGame();
      const events: string[] = [];
      const stops = [
        onGameUpdated((game) => {
          if (game.status === 'finished') events.push(`result, in memory: ${hasGame(game.gameId)}`);
        }),
        onGameSaved(({ gameId, saved }) =>
          events.push(`saved ${saved} ${gameId === g.gameId}, in memory: ${hasGame(gameId)}`),
        ),
        onGameRemoved((id) => events.push(`removed ${id === g.gameId}, in memory: ${hasGame(id)}`)),
      ];

      end(g);
      // While it is saved: in memory, finished; every action is refused with GAME_OVER.
      expect(gameManager.getGame(g.gameId).status).toBe('finished');
      expect(() => gameManager.resign(g.gameId, g.bob.playerId)).toThrow(
        expect.objectContaining({ code: 'GAME_OVER' }),
      );
      await waitForGameSaves();
      for (const stop of stops) stop();

      expect(events).toEqual([
        'result, in memory: true',
        'saved true true, in memory: true',
        'removed true, in memory: false',
      ]);
      expect(() => gameManager.getGame(g.gameId)).toThrow(
        expect.objectContaining({ code: 'GAME_NOT_FOUND' }),
      );
      expect(jest.getTimerCount()).toBe(0); // nothing left behind
    },
  );

  it('a save that fails: the players are told it is not saved; the game leaves memory all the same', async () => {
    jest
      .spyOn(memoryGamesRepository, 'insertFinishedGame')
      .mockRejectedValueOnce(new Error('database unreachable'));
    const g = activeGame();
    const saved: boolean[] = [];
    const removed: string[] = [];
    const stops = [
      onGameSaved((event) => saved.push(event.saved)),
      onGameRemoved((id) => removed.push(id)),
    ];

    gameManager.resign(g.gameId, g.alice.playerId);
    await waitForGameSaves();
    for (const stop of stops) stop();

    expect(saved).toEqual([false]);
    expect(removed).toEqual([g.gameId]);
    expect(hasGame(g.gameId)).toBe(false);
  });

  it("a finished game is not anyone's current game, nor counted, even while it is saved", async () => {
    const g = activeGame();
    gameManager.resign(g.gameId, g.alice.playerId);

    expect(gameManager.getCurrentGameSummary(g.alice.playerId)).toBeNull();
    expect(gameManager.getLiveGameStats()).toMatchObject({ waiting: 0, active: 0 });
    // Its players may start another game at once (one game per player, #175).
    expect(gameManager.createGame(g.alice, 'white').status).toBe('waiting');
    await waitForGameSaves();
    expect(() => gameManager.joinAsPlayer(g.gameId, g.bob)).toThrow(
      expect.objectContaining({ code: 'GAME_NOT_FOUND' }),
    );
  });

  it('savedToDb (#232): false while the save runs, true once saved; false when the save fails', async () => {
    const g = activeGame();
    const game = gameManager.getGame(g.gameId);
    expect(game.savedToDb).toBe(false);
    const seenAtSaved: boolean[] = [];
    const stop = onGameSaved(() => seenAtSaved.push(game.savedToDb));

    gameManager.resign(g.gameId, g.alice.playerId);
    expect(game.savedToDb).toBe(false); // finished, its save running
    await waitForGameSaves();

    expect(seenAtSaved).toEqual([true]);
    expect(game.savedToDb).toBe(true);

    jest
      .spyOn(memoryGamesRepository, 'insertFinishedGame')
      .mockRejectedValueOnce(new Error('database unreachable'));
    const other = activeGame();
    const failed = gameManager.getGame(other.gameId);
    gameManager.resign(other.gameId, other.alice.playerId);
    await waitForGameSaves();
    stop();

    expect(failed.savedToDb).toBe(false);
    expect(hasGame(other.gameId)).toBe(false); // as before: out of memory all the same
  });

  it('waitForGameSaves (#232): waits for a save still running; at once when none is', async () => {
    let openGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => (openGate = resolve));
    const insert = memoryGamesRepository.insertFinishedGame.bind(memoryGamesRepository);
    jest
      .spyOn(memoryGamesRepository, 'insertFinishedGame')
      .mockImplementationOnce(async (game, moves) => {
        await gate;
        await insert(game, moves);
      });
    await waitForGameSaves(); // nothing finished: returns at once
    const g = activeGame();
    gameManager.resign(g.gameId, g.alice.playerId);
    let done = false;
    const waiting = waitForGameSaves().then(() => (done = true));

    await Promise.resolve();
    await jest.advanceTimersByTimeAsync(500); // past several re-checks: still saving
    expect(done).toBe(false);
    expect(hasGame(g.gameId)).toBe(true);

    openGate();
    await waiting;
    expect(hasGame(g.gameId)).toBe(false);
  });

  it('findGameInMemoryOf (#232): waiting, being played, finished and still saving; then none', async () => {
    let openGate: () => void = () => {};
    const gate = new Promise<void>((resolve) => (openGate = resolve));
    const insert = memoryGamesRepository.insertFinishedGame.bind(memoryGamesRepository);
    jest
      .spyOn(memoryGamesRepository, 'insertFinishedGame')
      .mockImplementationOnce(async (game, moves) => {
        await gate;
        await insert(game, moves);
      });
    const alice = newPlayer();
    const bob = newPlayer();
    const game = gameManager.createGame(alice, 'white');
    expect(gameManager.findGameInMemoryOf(alice.playerId)).toEqual({
      gameId: game.gameId,
      status: 'waiting',
    });
    expect(gameManager.findGameInMemoryOf(bob.playerId)).toBeUndefined();

    gameManager.joinAsPlayer(game.gameId, bob);
    expect(gameManager.findGameInMemoryOf(bob.playerId)).toMatchObject({ status: 'active' });

    gameManager.resign(game.gameId, bob.playerId);
    // Not the current game any more, but still in memory while it is saved.
    expect(gameManager.getCurrentGameSummary(alice.playerId)).toBeNull();
    expect(gameManager.findGameInMemoryOf(alice.playerId)).toEqual({
      gameId: game.gameId,
      status: 'finished',
    });

    openGate();
    await waitForGameSaves();
    expect(gameManager.findGameInMemoryOf(alice.playerId)).toBeUndefined();
    expect(gameManager.findGameInMemoryOf(bob.playerId)).toBeUndefined();
  });

  it('clear() during the save: no save status or game-removed follows', async () => {
    const g = activeGame();
    gameManager.resign(g.gameId, g.alice.playerId);
    const events: string[] = [];
    const stops = [
      onGameSaved(() => events.push('saved')),
      onGameRemoved(() => events.push('removed')),
    ];

    gameManager.clear();
    await waitForGameSaves();
    for (const stop of stops) stop();

    expect(events).toEqual([]);
  });
});

/** Whether the game is still in server memory. */
function hasGame(gameId: string): boolean {
  try {
    gameManager.getGame(gameId);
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
    const game = gameManager.makeMove(gameId, alice.playerId, { from: 'e2', to: 'e4' });

    const TEN_MIN = 600_000;
    jest.advanceTimersByTime(TEN_MIN - 1); // Black thinks almost all of their 10 minutes
    expect(game.status).toBe('active');

    jest.advanceTimersByTime(1);
    expect(game.result).toEqual({ winner: 'white', reason: 'timeout' });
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
    return gameManager.getGame(gameId);
  }

  it('a player who goes away gets 60 s; reporting the same presence again changes nothing', () => {
    const game = gameAfterOpening();

    expect(gameManager.updatePresence(game, both)).toBe(false);
    expect(gameManager.updatePresence(game, blackGone)).toBe(true);
    expect(getGameView(game).disconnectMsLeft).toEqual({ white: null, black: 60_000 });
    expect(gameManager.updatePresence(game, blackGone)).toBe(false);
  });

  it("not back within 60 s â†’ that player loses (disconnected), even on the opponent's turn", () => {
    const game = gameAfterOpening(); // White to move
    jest.advanceTimersByTime(10_000);
    gameManager.updatePresence(game, blackGone);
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
    gameManager.updatePresence(game, blackGone);
    jest.advanceTimersByTime(30_000);

    expect(gameManager.updatePresence(game, both)).toBe(true);
    expect(getGameView(game).disconnectMsLeft).toEqual({ white: null, black: null });

    jest.advanceTimersByTime(40_000); // past the old deadline
    expect(game.status).toBe('active');
  });

  it('a deadline that already passed ends the game on the next sync', () => {
    const game = gameAfterOpening();
    gameManager.updatePresence(game, blackGone);

    jest.setSystemTime(Date.now() + 60_500); // the timer has not run yet

    expect(gameManager.updatePresence(game, both)).toBe(true);
    expect(game.result).toEqual({ winner: 'white', reason: 'disconnected' });
  });

  // Both deadlines passed before anything ran (e.g. the server was busy): the earlier one decides.
  it('away, then the clock runs out, both passed at once → the one that passed first decides (disconnected)', () => {
    const game = gameAfterOpening(); // White's 10 minutes run from here
    gameManager.updatePresence(game, blackGone); // Black must be back within 60 s

    jest.setSystemTime(Date.now() + 11 * 60_000); // past both; no timer has run

    expect(gameManager.updatePresence(game, both)).toBe(true);
    expect(game.result).toEqual({ winner: 'white', reason: 'disconnected' });
  });

  it('the clock runs out, then the away deadline, both passed at once → the clock decides (timeout)', () => {
    const game = gameAfterOpening(); // White's 10 minutes run from here
    jest.setSystemTime(Date.now() + 9 * 60_000 + 30_000);
    gameManager.updatePresence(game, blackGone); // Black's deadline: 10 min 30 s in

    jest.setSystemTime(Date.now() + 60_000); // 10 min 30 s: past both; no timer has run

    expect(gameManager.updatePresence(game, both)).toBe(true);
    expect(game.result).toEqual({ winner: 'black', reason: 'timeout' });
  });

  it('only for active games', () => {
    const alice = newPlayer();
    const waiting = gameManager.createGame(alice, 'white');

    expect(gameManager.updatePresence(waiting, { white: false, black: false })).toBe(false);
    expect(getGameView(waiting).disconnectMsLeft).toEqual({ white: null, black: null });
  });
});

describe('getCurrentGameSummary (GET /me/game, one game at most, #175)', () => {
  beforeEach(() => {
    jest.useFakeTimers();
  });
  afterEach(() => {
    jest.useRealTimers();
  });

  it('a waiting game: your color, nobody yet', () => {
    const alice = newPlayer();
    const { gameId, createdAt } = gameManager.createGame(alice, 'black');
    gameManager.createGame(newPlayer(), 'white'); // someone else's

    expect(gameManager.getCurrentGameSummary(alice.playerId)).toEqual({
      gameId,
      status: 'waiting',
      yourColor: 'black',
      opponent: null,
      movesPlayed: 0,
      bot: null,
      takebacks: 0,
      matchmaking: false,
      createdAt,
    });
  });

  it('a game being played, for each player: their color and the opponent (a name, no id)', () => {
    const { gameId, alice, bob } = activeGame();
    gameManager.makeMove(gameId, alice.playerId, { from: 'e2', to: 'e4' });

    expect(gameManager.getCurrentGameSummary(alice.playerId)).toMatchObject({
      gameId,
      status: 'active',
      yourColor: 'white',
      opponent: { name: bob.name },
      movesPlayed: 1,
    });
    expect(gameManager.getCurrentGameSummary(bob.playerId)?.opponent).toEqual({ name: alice.name });
  });

  it('no game → null', () => {
    gameManager.createGame(newPlayer(), 'white');
    expect(gameManager.getCurrentGameSummary(newPlayer().playerId)).toBeNull();
  });

  it('a game whose deadline passed is finished first, so it is left out', () => {
    const { gameId, alice } = activeGame();
    const game = gameManager.getGame(gameId);
    jest.setSystemTime(Date.now() + 60_500); // White missed the opening move; no timer ran

    expect(gameManager.getCurrentGameSummary(alice.playerId)).toBeNull();
    expect(game.result).toEqual({ winner: 'black', reason: 'no_first_move' });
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
    const { gameId } = gameManager.createGame(alice, 'white');

    jest.advanceTimersByTime(CREATOR_AWAY_TIMEOUT_MS - 1);
    expect(gameManager.getGame(gameId).status).toBe('waiting');

    jest.advanceTimersByTime(1);
    expect(() => gameManager.getGame(gameId)).toThrow(notFound);
    expect(() => gameManager.joinAsPlayer(gameId, newPlayer())).toThrow(notFound);
  });

  it('while the creator is connected the game stays, however long', () => {
    const alice = newPlayer();
    const game = gameManager.createGame(alice, 'black');

    expect(gameManager.updatePresence(game, { white: false, black: true })).toBe(false); // nothing to send
    jest.advanceTimersByTime(10 * CREATOR_AWAY_TIMEOUT_MS);

    expect(gameManager.getGame(game.gameId).status).toBe('waiting');
  });

  it('the creator leaving starts the minute; coming back in time cancels it', () => {
    const alice = newPlayer();
    const game = gameManager.createGame(alice, 'white');
    const here = { white: true, black: false };
    gameManager.updatePresence(game, here);

    jest.advanceTimersByTime(5 * 60_000);
    gameManager.updatePresence(game, nobody);
    jest.advanceTimersByTime(30_000);
    gameManager.updatePresence(game, here);
    jest.advanceTimersByTime(2 * CREATOR_AWAY_TIMEOUT_MS);
    expect(gameManager.getGame(game.gameId).status).toBe('waiting');

    gameManager.updatePresence(game, nobody);
    jest.advanceTimersByTime(CREATOR_AWAY_TIMEOUT_MS);
    expect(() => gameManager.getGame(game.gameId)).toThrow(notFound);
  });

  it('reporting "away" again does not restart the minute', () => {
    const alice = newPlayer();
    const game = gameManager.createGame(alice, 'white');

    jest.advanceTimersByTime(40_000);
    gameManager.updatePresence(game, nobody);
    jest.advanceTimersByTime(20_000);

    expect(() => gameManager.getGame(game.gameId)).toThrow(notFound);
  });

  it('a minute that has passed counts even before the timer runs', () => {
    const alice = newPlayer();
    const { gameId } = gameManager.createGame(alice, 'white');
    jest.setSystemTime(Date.now() + CREATOR_AWAY_TIMEOUT_MS); // no timer has run

    expect(gameManager.getCurrentGameSummary(alice.playerId)).toBeNull();
    expect(() => gameManager.getGame(gameId)).toThrow(notFound);
  });

  it('once someone joins, the rule is over: the game is active past the minute', () => {
    const { gameId, alice, bob } = activeGame();
    play(gameId, alice, bob, ['e2e4']);

    jest.advanceTimersByTime(2 * CREATOR_AWAY_TIMEOUT_MS);

    expect(gameManager.getGame(gameId).status).toBe('active');
  });
});

describe('cancelWaitingGame', () => {
  it('the creator cancels before anyone joined → the game is gone', () => {
    const alice = newPlayer();
    const { gameId } = gameManager.createGame(alice, 'white');

    gameManager.cancelWaitingGame(gameId, alice.playerId);

    expect(() => gameManager.getGame(gameId)).toThrow(
      expect.objectContaining({ code: 'GAME_NOT_FOUND' }),
    );
    expect(() => gameManager.joinAsPlayer(gameId, newPlayer())).toThrow(
      expect.objectContaining({ code: 'GAME_NOT_FOUND' }),
    );
    expect(gameManager.getCurrentGameSummary(alice.playerId)).toBeNull();
  });

  it('someone already joined → 409 GAME_NOT_WAITING, the game goes on', () => {
    const { gameId, alice, bob } = activeGame();

    for (const player of [alice, bob]) {
      expect(() => gameManager.cancelWaitingGame(gameId, player.playerId)).toThrow(
        expect.objectContaining({ code: 'GAME_NOT_WAITING', statusCode: 409 }),
      );
    }
    expect(gameManager.getGame(gameId).status).toBe('active');
  });

  it('not the creator, or an unknown game → 404 GAME_NOT_FOUND (#188)', () => {
    const { gameId } = gameManager.createGame(newPlayer(), 'black');

    expect(() => gameManager.cancelWaitingGame(gameId, newPlayer().playerId)).toThrow(
      expect.objectContaining({ code: 'GAME_NOT_FOUND', statusCode: 404 }),
    );
    expect(() => gameManager.cancelWaitingGame('ABCDEFGH', newPlayer().playerId)).toThrow(
      expect.objectContaining({ code: 'GAME_NOT_FOUND' }),
    );
    expect(gameManager.getGame(gameId).status).toBe('waiting');
  });
});

describe('removeStaleWaitingGames', () => {
  it('removes games nobody joined in time, keeps the rest', () => {
    const [alice, bob, carol] = [newPlayer(), newPlayer(), newPlayer()];
    const waiting = gameManager.createGame(alice, 'white');
    const active = gameManager.createGame(carol, 'white'); // one game per player (#175)
    gameManager.joinAsPlayer(active.gameId, bob);

    const later = Date.now() + WAITING_GAME_TTL_MS + 1;
    const removed = gameManager.removeStaleWaitingGames(later);

    expect(removed).toBe(1);
    expect(() => gameManager.getGame(waiting.gameId)).toThrow('Game not found');
    expect(gameManager.getGame(active.gameId).status).toBe('active');
  });

  it('keeps waiting games that are still young', () => {
    const alice = newPlayer();
    const game = gameManager.createGame(alice, 'black');

    expect(gameManager.removeStaleWaitingGames(Date.now() + WAITING_GAME_TTL_MS - 1000)).toBe(0);
    expect(gameManager.getGame(game.gameId).status).toBe('waiting');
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
      events.push(`updated ${game.gameId} ${game.status}`),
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

  it('a cancelled waiting game', () => {
    const alice = newPlayer();
    const { gameId } = gameManager.createGame(alice, 'white');

    gameManager.cancelWaitingGame(gameId, alice.playerId);

    expect(events).toEqual([`removed ${gameId}`]);
  });

  it('a waiting game whose creator was away for the minute', () => {
    const { gameId } = gameManager.createGame(newPlayer(), 'white');

    jest.advanceTimersByTime(CREATOR_AWAY_TIMEOUT_MS);

    expect(events).toEqual([`removed ${gameId}`]);
  });

  it('the 4-hour cleanup: only the games it removes', () => {
    const stale = gameManager.createGame(newPlayer(), 'white');
    gameManager.updatePresence(stale, { white: true, black: false }); // creator still there: only the cleanup removes it
    const { gameId: activeId } = activeGame();
    events = [];

    gameManager.removeStaleWaitingGames(Date.now() + WAITING_GAME_TTL_MS + 1);

    expect(events).toEqual([`removed ${stale.gameId}`]);
    expect(gameManager.getGame(activeId).status).toBe('active');
  });

  it('a game that ends: after its last update (the result) and its save (#177, #221)', async () => {
    const { gameId, alice } = activeGame();
    events = [];

    gameManager.resign(gameId, alice.playerId);
    expect(events).toEqual([`updated ${gameId} finished`]);

    await waitForGameSaves();
    expect(events).toEqual([`updated ${gameId} finished`, `removed ${gameId}`]);
  });

  it('not for games that stay in memory: joined, or being played', () => {
    const { gameId, alice, bob } = activeGame();
    play(gameId, alice, bob, ['e2e4']);
    jest.advanceTimersByTime(1);

    expect(events.filter((event) => event.startsWith('removed'))).toEqual([]);
  });
});

describe('GameManager (GitHub issue #217)', () => {
  it('each instance owns its own games: nothing is shared between instances', () => {
    const other = new GameManager();
    const alice = newPlayer();
    const game = other.createGame(alice, 'white');

    expect(other.findGame(game.gameId)).toBe(game);
    expect(gameManager.findGame(game.gameId)).toBeUndefined();
    expect(gameManager.getCurrentGameSummary(alice.playerId)).toBeNull();
    expect(other.getLiveGameStats()).toMatchObject({ waiting: 1, active: 0 });
    expect(gameManager.getLiveGameStats()).toMatchObject({ waiting: 0, active: 0 });

    other.clear();
    expect(other.findGame(game.gameId)).toBeUndefined();
  });

  it('a method keeps working when called through the instance after clear()', () => {
    const { gameId, alice } = activeGame();
    gameManager.clear();
    expect(() => gameManager.makeMove(gameId, alice.playerId, { from: 'e2', to: 'e4' })).toThrow(
      expect.objectContaining({ code: 'GAME_NOT_FOUND' }),
    );
    const again = activeGame();
    expect(
      gameManager.makeMove(again.gameId, again.alice.playerId, { from: 'e2', to: 'e4' }).moves,
    ).toHaveLength(1);
  });

  it('a game holds its own timer (no separate map), cleared when the game ends', () => {
    const { gameId, alice } = activeGame();
    const game = gameManager.findGame(gameId)!;
    expect(game.timer).not.toBeNull(); // the first-move deadline
    expect(game.lastTakebackAt).toBeNull();

    gameManager.resign(gameId, alice.playerId);
    expect(game.timer).toBeNull();
  });

  it('clear() stops the timer of every game in memory', () => {
    const waiting = gameManager.createGame(newPlayer(), 'white');
    const { gameId } = activeGame();
    const games = [gameManager.findGame(waiting.gameId)!, gameManager.findGame(gameId)!];
    expect(games.map((game) => game.timer)).not.toContain(null);

    gameManager.clear();
    expect(games.map((game) => game.timer)).toEqual([null, null]);
  });
});

describe('spectators on the game (GitHub issue #220)', () => {
  it('addSpectator: each user once; the count is in every view; removeSpectator takes them off', () => {
    const alice = newPlayer();
    const game = gameManager.createGame(alice, 'white', 'public');
    const carol = newPlayer();

    expect(gameManager.addSpectator(game.gameId, carol)).toBe(true);
    expect(gameManager.addSpectator(game.gameId, carol)).toBe(false); // already watching
    expect(game.spectators).toEqual(new Map([[carol.playerId, { name: carol.name }]]));
    expect(getGameView(game).spectators).toBe(1);
    expect(gameManager.countAllSpectators()).toBe(1);

    expect(gameManager.removeSpectator(game.gameId, carol.playerId)).toBe(true);
    expect(gameManager.removeSpectator(game.gameId, carol.playerId)).toBe(false);
    expect(getGameView(game).spectators).toBe(0);
  });

  it('a spectator who takes the empty seat stops counting as a spectator', () => {
    const game = gameManager.createGame(newPlayer(), 'white', 'public');
    const carol = newPlayer();
    gameManager.addSpectator(game.gameId, carol);

    gameManager.joinAsPlayer(game.gameId, carol);

    expect(game.spectators.size).toBe(0);
    expect(game.black?.playerId).toBe(carol.playerId);
  });

  it('a game that left memory: nothing to add or remove', () => {
    expect(gameManager.addSpectator('ABCDEFGH', newPlayer())).toBe(false);
    expect(gameManager.removeSpectator('ABCDEFGH', 'nobody')).toBe(false);
  });

  it('countAllSpectators adds up every live game', () => {
    const games = [1, 2].map(() => gameManager.createGame(newPlayer(), 'white', 'public'));
    gameManager.addSpectator(games[0]!.gameId, newPlayer());
    gameManager.addSpectator(games[1]!.gameId, newPlayer());
    gameManager.addSpectator(games[1]!.gameId, newPlayer());
    expect(gameManager.countAllSpectators()).toBe(3);
  });
});

describe('who someone is on the WebSocket (getSocketAccess, requireWatchable; GitHub issue #222)', () => {
  it('a player: their seat, in any status', () => {
    const { gameId, alice } = activeGame();
    expect(gameManager.getSocketAccess(gameId, alice.playerId)).toMatchObject({ role: 'player' });
  });

  it('anyone else, a waiting game: offered the seat; watching too when it is public', () => {
    const [alice, bob] = [newPlayer(), newPlayer()];
    const privateGame = gameManager.createGame(alice, 'white');
    expect(gameManager.getSocketAccess(privateGame.gameId, bob.playerId)).toMatchObject({
      role: 'visitor',
      offer: 'join',
      canWatch: false,
    });
    gameManager.cancelWaitingGame(privateGame.gameId, alice.playerId);

    const publicGame = gameManager.createGame(alice, 'white', 'public');
    expect(gameManager.getSocketAccess(publicGame.gameId, bob.playerId)).toMatchObject({
      role: 'visitor',
      offer: 'join',
      canWatch: true,
    });
    // Nobody is seated by being offered.
    expect(publicGame.black).toBeNull();
  });

  it('anyone else, a game being played: offered watching (public), refused (private)', () => {
    const [alice, bob, carol] = [newPlayer(), newPlayer(), newPlayer()];
    const publicGame = gameManager.createGame(alice, 'white', 'public');
    gameManager.joinAsPlayer(publicGame.gameId, bob);
    expect(gameManager.getSocketAccess(publicGame.gameId, carol.playerId)).toMatchObject({
      role: 'visitor',
      offer: 'watch',
    });

    const { gameId: privateId } = activeGame();
    expect(() => gameManager.getSocketAccess(privateId, carol.playerId)).toThrow(
      expect.objectContaining({ code: 'GAME_PRIVATE' }),
    );
  });

  it('someone with a game of their own: GAME_IN_PROGRESS, offered nothing', () => {
    const [alice, carol] = [newPlayer(), newPlayer()];
    const { gameId } = gameManager.createGame(alice, 'white', 'public');
    gameManager.createGame(carol, 'white');
    expect(() => gameManager.getSocketAccess(gameId, carol.playerId)).toThrow(
      expect.objectContaining({ code: 'GAME_IN_PROGRESS' }),
    );
    expect(() => gameManager.requireWatchable(gameId, carol.playerId)).toThrow(
      expect.objectContaining({ code: 'GAME_IN_PROGRESS' }),
    );
  });

  it('requireWatchable: a public game only', () => {
    const [alice, bob] = [newPlayer(), newPlayer()];
    const publicGame = gameManager.createGame(alice, 'white', 'public');
    expect(gameManager.requireWatchable(publicGame.gameId, bob.playerId)).toBe(publicGame);
    const { gameId: privateId } = activeGame();
    expect(() => gameManager.requireWatchable(privateId, bob.playerId)).toThrow(
      expect.objectContaining({ code: 'GAME_PRIVATE' }),
    );
  });
});
