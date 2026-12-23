/**
 * How the bot answers a draw offer (GitHub issue #61): material, the evaluation from its own
 * side, mate scores, and repeat offers.
 */
import { describe, expect, it } from '@jest/globals';
import {
  DRAW_ACCEPT_MAX_CP,
  DRAW_MAX_PIECE_POINTS,
  DRAW_REPEAT_PLIES,
  botAcceptsDraw,
  botSideScore,
  isDrawableMaterial,
  isRepeatOffer,
  piecePoints,
} from '../../../src/game/bot-draw.js';
import { STARTING_FEN } from '../../../src/game/types.js';

/** White: two rooks and a bishop (13). Black: a queen and a knight (12). Pawns don't count. */
const THIRTEEN = '3qk1n1/pppp4/8/8/8/8/PPPP4/R1B1K2R w - - 0 1';
/** White: a queen and a rook (14): too much to agree a draw. */
const FOURTEEN = '4k3/8/8/8/8/8/8/R2QK3 w - - 0 1';
const KINGS_ONLY = '4k3/8/8/8/8/8/8/4K3 w - - 0 1';

describe('piece points (queen 9, rook 5, bishop or knight 3; pawns and kings 0)', () => {
  it('counts each side from the FEN', () => {
    expect(piecePoints(STARTING_FEN)).toEqual({ white: 31, black: 31 });
    expect(piecePoints(THIRTEEN)).toEqual({ white: 13, black: 12 });
    expect(piecePoints(FOURTEEN)).toEqual({ white: 14, black: 0 });
    expect(piecePoints(KINGS_ONLY)).toEqual({ white: 0, black: 0 });
  });

  it(`a draw is possible only when each side has at most ${DRAW_MAX_PIECE_POINTS}`, () => {
    expect(isDrawableMaterial(THIRTEEN)).toBe(true);
    expect(isDrawableMaterial(KINGS_ONLY)).toBe(true);
    expect(isDrawableMaterial(FOURTEEN)).toBe(false);
    expect(isDrawableMaterial(STARTING_FEN)).toBe(false);
  });
});

describe('the score from the bot’s side', () => {
  it('the engine reports for the side to move: the sign flips when the player is to move', () => {
    expect(botSideScore({ evalCp: 40 }, true)).toBe(40);
    expect(botSideScore({ evalCp: 40 }, false)).toBe(-40);
    expect(botSideScore({}, true)).toBe(0);
  });

  it('a forced mate is beyond any centipawn score', () => {
    expect(botSideScore({ mateIn: 3 }, true)).toBe(Number.MAX_SAFE_INTEGER);
    expect(botSideScore({ mateIn: -2 }, true)).toBe(-Number.MAX_SAFE_INTEGER);
    expect(botSideScore({ mateIn: 3 }, false)).toBe(-Number.MAX_SAFE_INTEGER);
  });
});

describe('accepting', () => {
  it(`accepts at +${DRAW_ACCEPT_MAX_CP / 100} pawns or less for the bot, with little material`, () => {
    expect(botAcceptsDraw({ evalCp: DRAW_ACCEPT_MAX_CP }, true, THIRTEEN)).toBe(true);
    expect(botAcceptsDraw({ evalCp: -200 }, true, THIRTEEN)).toBe(true);
    expect(botAcceptsDraw({ evalCp: 200 }, false, KINGS_ONLY)).toBe(true); // the player is better
  });

  it('declines when the bot is better', () => {
    expect(botAcceptsDraw({ evalCp: DRAW_ACCEPT_MAX_CP + 1 }, true, THIRTEEN)).toBe(false);
    expect(botAcceptsDraw({ mateIn: 5 }, true, THIRTEEN)).toBe(false);
  });

  it('declines with too much material, whatever the evaluation', () => {
    expect(botAcceptsDraw({ evalCp: -500 }, true, FOURTEEN)).toBe(false);
    expect(botAcceptsDraw({ evalCp: 0 }, true, STARTING_FEN)).toBe(false);
  });

  it('a bot being mated accepts (little material)', () => {
    expect(botAcceptsDraw({ mateIn: -1 }, true, THIRTEEN)).toBe(true);
  });
});

describe('repeat offers', () => {
  it(`within ${DRAW_REPEAT_PLIES} plies (5 moves) of a declined offer`, () => {
    expect(isRepeatOffer(4, undefined)).toBe(false); // never declined
    expect(isRepeatOffer(4, 4)).toBe(true);
    expect(isRepeatOffer(14, 4)).toBe(true);
    expect(isRepeatOffer(15, 4)).toBe(false);
    expect(isRepeatOffer(2, 4)).toBe(true); // after a takeback (#94)
  });
});
