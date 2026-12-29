import { describe, expect, it } from '@jest/globals';
import {
  canCheckmate,
  ChessPosition,
  firstIllegalUciMove,
  isLegalUciMove,
  isValidFen,
  describeUciMoves,
  legalUciMoves,
} from '../../../src/game/chess-rules.js';
import { STARTING_FEN, type MoveRequest } from '../../../src/game/types.js';

// White pawn on e7 about to promote; kings on e1 (white) and a2 (black).
const PROMOTION_FEN = '8/4P3/8/8/8/8/k7/4K3 w - - 0 1';

/** "e2e4" → { from: 'e2', to: 'e4' } */
function moves(...list: string[]): MoveRequest[] {
  return list.map((m) => ({ from: m.slice(0, 2), to: m.slice(2, 4) }));
}

/** A board at `fen`, with `history` played on it, then `request` tried. */
function tryMove(fen: string, history: MoveRequest[], request: MoveRequest) {
  const position = new ChessPosition(fen);
  for (const played of history) position.tryMove(played);
  return position.tryMove(request);
}

describe('canCheckmate', () => {
  it('full army → yes', () => {
    expect(canCheckmate(STARTING_FEN, 'white')).toBe(true);
  });

  it('lone king → no', () => {
    // White: king only. Black: king + queen.
    expect(canCheckmate('4k3/8/8/8/8/8/8/q3K3 w - - 0 1', 'white')).toBe(false);
  });

  it('king + one knight against a lone king → no', () => {
    expect(canCheckmate('4k3/8/8/8/8/8/8/1N2K3 w - - 0 1', 'white')).toBe(false);
  });

  it('king + one bishop against king + pawn → yes (the pawn can block its own king)', () => {
    expect(canCheckmate('4k3/4p3/8/8/8/8/8/2B1K3 w - - 0 1', 'white')).toBe(true);
  });

  it('king + pawn → yes (it can promote)', () => {
    expect(canCheckmate('4k3/8/8/8/8/8/4P3/4K3 w - - 0 1', 'white')).toBe(true);
  });
});

describe('tryMove', () => {
  it('a legal move → new position, the move in SAN, the other side to move, no ending', () => {
    const result = tryMove(STARTING_FEN, [], { from: 'e2', to: 'e4' });

    expect(result).toEqual({
      legal: true,
      move: { color: 'white', from: 'e2', to: 'e4', san: 'e4' },
      fen: 'rnbqkbnr/pppppppp/8/8/4P3/8/PPPP1PPP/RNBQKBNR b KQkq - 0 1',
      turn: 'black',
      ending: null,
    });
  });

  it('the move is played after the history', () => {
    const result = tryMove(STARTING_FEN, moves('e2e4', 'e7e5'), { from: 'g1', to: 'f3' });

    expect(result).toMatchObject({
      legal: true,
      move: { color: 'white', san: 'Nf3' },
      fen: 'rnbqkbnr/pppp1ppp/8/4p3/4P3/5N2/PPPP1PPP/RNBQKB1R b KQkq - 1 2',
    });
  });

  it('an illegal move → legal: false with a reason', () => {
    expect(tryMove(STARTING_FEN, [], { from: 'e2', to: 'e5' })).toEqual({
      legal: false,
      reason: 'e2-e5 is not a legal move',
    });
  });

  it('moving from an empty square is illegal', () => {
    expect(tryMove(STARTING_FEN, [], { from: 'e4', to: 'e5' }).legal).toBe(false);
  });

  it("moving the opponent's piece is illegal", () => {
    expect(tryMove(STARTING_FEN, [], { from: 'e7', to: 'e5' }).legal).toBe(false);
  });

  it('a pawn reaching the last rank without a promotion piece is refused with a clear reason', () => {
    expect(tryMove(PROMOTION_FEN, [], { from: 'e7', to: 'e8' })).toEqual({
      legal: false,
      reason: 'This move needs a promotion piece (q, r, b or n)',
    });
  });

  it('promotion to the chosen piece', () => {
    const result = tryMove(PROMOTION_FEN, [], { from: 'e7', to: 'e8', promotion: 'n' });

    expect(result).toMatchObject({
      legal: true,
      move: { from: 'e7', to: 'e8', promotion: 'n', san: 'e8=N' },
    });
  });

  it('a refused move leaves the board unchanged: the next legal move plays from the same position', () => {
    const position = new ChessPosition(PROMOTION_FEN);

    expect(position.tryMove({ from: 'e7', to: 'e8' }).legal).toBe(false); // no promotion piece
    expect(position.tryMove({ from: 'e1', to: 'e3' }).legal).toBe(false); // not a king move

    expect(position.tryMove({ from: 'e7', to: 'e8', promotion: 'q' })).toMatchObject({
      legal: true,
      move: { color: 'white', san: 'e8=Q' },
      fen: '4Q3/8/8/8/8/8/k7/4K3 b - - 0 1',
    });
  });

  it('a promotion piece on an ordinary move is ignored', () => {
    const result = tryMove(STARTING_FEN, [], { from: 'e2', to: 'e4', promotion: 'q' });

    expect(result).toMatchObject({ legal: true, move: { san: 'e4' } });
    expect(result.legal && result.move.promotion).toBeFalsy();
  });
});

describe('tryMove — game endings', () => {
  it('checkmate → the mover wins', () => {
    // Fool's mate: 1. f3 e5 2. g4 Qh4#
    const result = tryMove(STARTING_FEN, moves('f2f3', 'e7e5', 'g2g4'), {
      from: 'd8',
      to: 'h4',
    });

    expect(result).toMatchObject({
      legal: true,
      move: { san: 'Qh4#' },
      ending: { winner: 'black', reason: 'checkmate' },
    });
  });

  it('stalemate → draw', () => {
    // White: Kg6, Qe7. Black: Kh8. Qf7 leaves Black no legal move, not in check.
    const result = tryMove('7k/4Q3/6K1/8/8/8/8/8 w - - 0 1', [], { from: 'e7', to: 'f7' });

    expect(result).toMatchObject({ ending: { winner: null, reason: 'stalemate' } });
  });

  it('insufficient material → draw', () => {
    // White king takes the last pawn: king against king.
    const result = tryMove('4k3/8/8/8/8/8/3p4/4K3 w - - 0 1', [], { from: 'e1', to: 'd2' });

    expect(result).toMatchObject({ ending: { winner: null, reason: 'insufficient_material' } });
  });

  it('threefold repetition → draw (needs the history, not just the position)', () => {
    // Knights out and back twice: the starting position appears for the third time.
    const history = moves('g1f3', 'g8f6', 'f3g1', 'f6g8', 'g1f3', 'g8f6', 'f3g1');

    const result = tryMove(STARTING_FEN, history, { from: 'f6', to: 'g8' });

    expect(result).toMatchObject({ ending: { winner: null, reason: 'threefold_repetition' } });
  });

  it('the same position only twice → no ending', () => {
    const history = moves('g1f3', 'g8f6', 'f3g1');

    expect(tryMove(STARTING_FEN, history, { from: 'f6', to: 'g8' })).toMatchObject({
      ending: null,
    });
  });

  it('fifty-move rule → draw', () => {
    // 99 half-moves without a capture or pawn move; one more quiet move makes 100.
    const result = tryMove('4k3/8/8/8/8/8/8/R3K3 w - - 99 80', [], { from: 'a1', to: 'a2' });

    expect(result).toMatchObject({ ending: { winner: null, reason: 'fifty_move_rule' } });
  });
});

describe('canCheckmate', () => {
  it('returns false for K+B vs K+B with same-coloured bishops', () => {
    // Both bishops on light squares (d1 and c8)
    const fen = '2b4k/8/8/8/8/8/8/3B3K w - - 0 1';
    expect(canCheckmate(fen, 'white')).toBe(false);
    expect(canCheckmate(fen, 'black')).toBe(false);
  });

  it('returns true for K+B vs K+B with opposite-coloured bishops', () => {
    const fen = '2b4k/8/8/8/8/8/8/2B4K w - - 0 1';
    expect(canCheckmate(fen, 'white')).toBe(true);
    expect(canCheckmate(fen, 'black')).toBe(true);
  });

  it('returns true for K+N vs K+N', () => {
    const fen = '1n5k/8/8/8/8/8/8/1N5K w - - 0 1';
    expect(canCheckmate(fen, 'white')).toBe(true);
    expect(canCheckmate(fen, 'black')).toBe(true);
  });
});

// For the bot engine (GitHub issue #59): positions as a FEN plus UCI moves, as engines speak.
describe('UCI helpers', () => {
  const START = 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1';

  it('isValidFen', () => {
    expect(isValidFen(START)).toBe(true);
    expect(isValidFen('8/8/8/8/8/8/8/8 w - - 0 1')).toBe(false); // no kings
    expect(isValidFen('not a fen')).toBe(false);
  });

  it('legalUciMoves: sorted, from the position after the moves', () => {
    const moves = legalUciMoves(START);
    expect(moves).toHaveLength(20);
    expect(moves[0]).toBe('a2a3');
    expect(moves).toEqual([...moves].sort());
    expect(legalUciMoves(START, ['e2e4'])).toContain('e7e5');
  });

  it('legalUciMoves: promotions carry their piece', () => {
    expect(legalUciMoves('8/P6k/8/8/8/8/8/K7 w - - 0 1')).toEqual(
      expect.arrayContaining(['a7a8q', 'a7a8r', 'a7a8b', 'a7a8n']),
    );
  });

  it('legalUciMoves: empty when the game is over or the input is wrong', () => {
    expect(legalUciMoves(START, ['f2f3', 'e7e5', 'g2g4', 'd8h4'])).toEqual([]); // mated
    expect(legalUciMoves('not a fen')).toEqual([]);
    expect(legalUciMoves(START, ['e2e5'])).toEqual([]); // an illegal move on the way
    expect(legalUciMoves(START, ['e2-e4'])).toEqual([]); // not UCI
  });

  it('isLegalUciMove', () => {
    expect(isLegalUciMove(START, [], 'g1f3')).toBe(true);
    expect(isLegalUciMove(START, ['e2e4'], 'e7e5')).toBe(true);
    expect(isLegalUciMove(START, [], 'e2e5')).toBe(false);
    expect(isLegalUciMove(START, [], '(none)')).toBe(false);
    expect(isLegalUciMove(START, ['e2e5'], 'e7e5')).toBe(false);
    expect(isLegalUciMove('not a fen', [], 'e2e4')).toBe(false);
  });
});

describe('firstIllegalUciMove (one replay, #252)', () => {
  const START = STARTING_FEN;
  // Knights out and back: legal for as long as we like (chess.js doesn't end it on repetition).
  const shuffle = (plies: number) =>
    Array.from({ length: plies }, (_, i) => ['g1f3', 'g8f6', 'f3g1', 'f6g8'][i % 4]!);

  it('-1 when every move is legal (or there are none)', () => {
    expect(firstIllegalUciMove(START, [])).toBe(-1);
    expect(firstIllegalUciMove(START, ['e2e4', 'e7e5', 'g1f3'])).toBe(-1);
    expect(firstIllegalUciMove(START, shuffle(40))).toBe(-1);
  });

  it('the index of the first illegal move: at the start, in the middle, at the end', () => {
    expect(firstIllegalUciMove(START, ['e2e5', 'e7e5'])).toBe(0);
    expect(firstIllegalUciMove(START, ['e2e4', 'e7e5', 'e4e5', 'd7d5'])).toBe(2);
    expect(firstIllegalUciMove(START, ['e2e4', 'e2e4'])).toBe(1); // the piece already moved
    expect(firstIllegalUciMove(START, ['e7e5'])).toBe(0); // black's move on white's turn
    expect(firstIllegalUciMove(START, [...shuffle(10), 'a1a8'])).toBe(10);
  });

  it('a malformed move is illegal', () => {
    for (const bad of ['e2-e4', 'E2E4', 'e2e4 ', 'e2e4\nquit', '(none)', '', 'e2e4qq', 'e2e9']) {
      expect(firstIllegalUciMove(START, ['g1f3', bad])).toBe(1);
    }
  });

  it('as strict as isLegalUciMove about promotions: a needless suffix or a missing one is illegal', () => {
    // White pawn on e7 about to promote; kings on e1 and a2.
    const promote = '8/4P3/8/8/8/8/k7/4K3 w - - 0 1';
    expect(firstIllegalUciMove(promote, ['e7e8q'])).toBe(-1);
    expect(firstIllegalUciMove(promote, ['e7e8n'])).toBe(-1);
    expect(firstIllegalUciMove(promote, ['e7e8'])).toBe(0);
    expect(firstIllegalUciMove(START, ['e2e4q'])).toBe(0);
    expect(firstIllegalUciMove(START, ['g1f3', 'e7e5q'])).toBe(1);
    expect(isLegalUciMove(START, [], 'e2e4q')).toBe(false);
  });

  it('agrees with isLegalUciMove move by move', () => {
    const games = [
      ['e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1b5', 'a7a6'],
      ['d2d4', 'd7d5', 'c2c4', 'e7e6', 'b1c3', 'g8f6', 'c1g5'],
      ['f2f3', 'e7e5', 'g2g4', 'd8h4', 'a2a3'], // a move after mate
      ['e2e4', 'd7d5', 'e4d5', 'd8d5', 'e1e2', 'd5e5'],
    ];
    for (const moves of games) {
      const expected = moves.findIndex(
        (move, i) => !isLegalUciMove(START, moves.slice(0, i), move),
      );
      expect(firstIllegalUciMove(START, moves)).toBe(expected);
    }
  });

  it('an invalid FEN: the first move is illegal (no moves: -1)', () => {
    expect(firstIllegalUciMove('not a fen', ['e2e4'])).toBe(0);
    expect(firstIllegalUciMove('not a fen', [])).toBe(-1);
  });

  it('a long game is checked in one replay: 400 plies well under the old cost of 60', () => {
    const started = performance.now();
    expect(firstIllegalUciMove(START, shuffle(400))).toBe(-1);
    // The old check took about 340 ms at 60 plies and grew with the square of the length.
    expect(performance.now() - started).toBeLessThan(300);
  });
});

describe('undo (takebacks in bot games, #94)', () => {
  const play = (position: ChessPosition, ...moves: string[]) =>
    moves.map((uci) => {
      const result = position.tryMove({
        from: uci.slice(0, 2),
        to: uci.slice(2, 4),
        ...(uci[4] && { promotion: uci[4] as 'q' }),
      });
      if (!result.legal) throw new Error(`${uci}: ${result.reason}`);
      return result;
    });

  it('takes back 1 or 2 moves: the earlier position and side to move', () => {
    const position = new ChessPosition();
    const [afterE4] = play(position, 'e2e4', 'e7e5', 'g1f3');
    expect(position.undo(2)).toEqual({ fen: afterE4!.fen, turn: 'black' });
    expect(position.undo(1)).toEqual({ fen: STARTING_FEN, turn: 'white' });
    // The position plays on normally afterwards.
    expect(play(position, 'd2d4')[0]).toMatchObject({ legal: true, turn: 'black' });
  });

  it('takes back a promotion: the pawn is back on the 7th rank', () => {
    const fen = '4k3/P7/8/8/8/8/8/4K3 w - - 0 1';
    const position = new ChessPosition(fen);
    expect(play(position, 'a7a8q')[0]).toMatchObject({ move: { promotion: 'q', san: 'a8=Q+' } });
    expect(position.undo(1)).toEqual({ fen, turn: 'white' });
    expect(play(position, 'a7a8n')[0]).toMatchObject({ move: { promotion: 'n' } });
  });

  it('repetitions are counted as if the taken-back moves were never played', () => {
    const position = new ChessPosition();
    const shuffle = ['g1f3', 'g8f6', 'f3g1', 'f6g8']; // back to the start: its 2nd time
    play(position, ...shuffle);
    position.undo(4); // the start position has been seen once again
    const again = play(position, ...shuffle);
    expect(again.at(-1)).toMatchObject({ legal: true, ending: null }); // twice, not three times
    const third = play(position, ...shuffle);
    expect(third.at(-1)).toMatchObject({
      ending: { winner: null, reason: 'threefold_repetition' },
    });
  });

  it('a position reached 3 times only through a takeback is still a repetition', () => {
    const position = new ChessPosition();
    const shuffle = ['g1f3', 'g8f6', 'f3g1', 'f6g8'];
    play(position, ...shuffle, ...shuffle.slice(0, 3)); // start position seen twice
    position.undo(1);
    const last = play(position, 'f3g1', 'f6g8');
    expect(last.at(-1)).toMatchObject({
      ending: { winner: null, reason: 'threefold_repetition' },
    });
  });

  it('refuses to take back more moves than were played, or a bad count', () => {
    const position = new ChessPosition();
    play(position, 'e2e4');
    expect(() => position.undo(2)).toThrow(RangeError);
    expect(() => position.undo(0)).toThrow(RangeError);
    expect(() => position.undo(1.5)).toThrow(RangeError);
    expect(position.undo(1)).toEqual({ fen: STARTING_FEN, turn: 'white' });
  });
});

describe('describeUciMoves (bot characters, GitHub issue #141)', () => {
  it('check, capture values, castling and pawns toward the enemy king', () => {
    // 1. e4 e5 2. Nf3 Nc6 3. Bc4 Nf6 4. Ng5 d5 5. exd5: Black to move.
    const moves = ['e2e4', 'e7e5', 'g1f3', 'b8c6', 'f1c4', 'g8f6', 'f3g5', 'd7d5', 'e4d5'];
    const features = describeUciMoves(STARTING_FEN, moves, ['f6d5', 'f8b4', 'h7h6', 'a7a6']);
    expect(features).toEqual([
      // Nxd5 takes a pawn with a knight.
      { uci: 'f6d5', check: false, captured: 1, mover: 3, castle: false, pawnTowardKing: false },
      // Bb4 is no check: White's d2 pawn blocks it.
      { uci: 'f8b4', check: false, captured: 0, mover: 3, castle: false, pawnTowardKing: false },
      // h6 is not near White's king on e1; a6 neither.
      { uci: 'h7h6', check: false, captured: 0, mover: 1, castle: false, pawnTowardKing: false },
      { uci: 'a7a6', check: false, captured: 0, mover: 1, castle: false, pawnTowardKing: false },
    ]);
  });

  it('a check, and a mate counts as one', () => {
    // 1. f3 e5 2. g4: Qh4 is mate.
    const [mate, quiet] = describeUciMoves(
      STARTING_FEN,
      ['f2f3', 'e7e5', 'g2g4'],
      ['d8h4', 'a7a6'],
    )!;
    expect(mate).toMatchObject({ check: true, mover: 9, captured: 0 });
    expect(quiet).toMatchObject({ check: false });
  });

  it('castling, and a pawn storm on the castled king', () => {
    // White castles; Black's king is on g8 after 4...O-O, so g- and h-pawn pushes storm it.
    const moves = ['e2e4', 'e7e5', 'g1f3', 'g8f6', 'f1c4', 'f8c5', 'd2d3', 'e8g8'];
    const [castle, storm, far] = describeUciMoves(STARTING_FEN, moves, ['e1g1', 'h2h4', 'a2a4'])!;
    expect(castle).toMatchObject({ castle: true, mover: 0 });
    expect(storm).toMatchObject({ pawnTowardKing: true, mover: 1 });
    expect(far).toMatchObject({ pawnTowardKing: false });
  });

  it('null for an illegal candidate, an illegal move in the history or a bad FEN', () => {
    expect(describeUciMoves(STARTING_FEN, [], ['e2e5'])).toBeNull();
    expect(describeUciMoves(STARTING_FEN, ['e2e5'], ['e7e5'])).toBeNull();
    expect(describeUciMoves('not a fen', [], ['e2e4'])).toBeNull();
    expect(describeUciMoves(STARTING_FEN, [], [])).toEqual([]);
  });
});
