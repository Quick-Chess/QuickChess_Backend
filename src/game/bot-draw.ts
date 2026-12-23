/**
 * How the bot answers a draw offer (GitHub issue #61). Pure: the bot loop
 * (services/bot-player.service.ts) runs the engine's evaluation and calls these.
 *
 * The bot accepts when both hold:
 *   - its evaluation, from its own side, is at most +0.3 pawns (it isn't better)
 *   - each side has at most 13 points of pieces left: queen 9, rook 5, bishop or knight 3;
 *     pawns and kings are not counted (an endgame, not a middlegame it could still win)
 * Otherwise it declines. An offer within 5 moves (10 plies) of a declined one is declined at
 * once, without a search. The bot never offers a draw itself.
 */
import type { Evaluation } from '../engine/types.js';
import type { Color } from './types.js';

/** How long the evaluation for a draw answer thinks. */
export const DRAW_EVAL_MS = 300;
/** The bot accepts only if its evaluation is at most this, in centipawns, from its side. */
export const DRAW_ACCEPT_MAX_CP = 30;
/** Neither side may have more than this many points of pieces (pawns not counted). */
export const DRAW_MAX_PIECE_POINTS = 13;
/** An offer this many plies or fewer after a declined one is declined without a search. */
export const DRAW_REPEAT_PLIES = 10;

const PIECE_POINTS: Record<string, number> = { q: 9, r: 5, b: 3, n: 3 };

/** Each side's pieces in points (queen 9, rook 5, bishop or knight 3), from a FEN. */
export function piecePoints(fen: string): Record<Color, number> {
  const points = { white: 0, black: 0 };
  const board = fen.split(' ')[0] ?? '';
  for (const char of board) {
    const value = PIECE_POINTS[char.toLowerCase()];
    if (value === undefined) continue;
    points[char === char.toUpperCase() ? 'white' : 'black'] += value;
  }
  return points;
}

/** Few enough pieces left for the bot to consider a draw at all (checked before any search). */
export function isDrawableMaterial(fen: string): boolean {
  const points = piecePoints(fen);
  return points.white <= DRAW_MAX_PIECE_POINTS && points.black <= DRAW_MAX_PIECE_POINTS;
}

/**
 * The evaluation in centipawns from the bot's side. The engine reports it from the side to
 * move's point of view. A forced mate counts as far beyond any centipawn score.
 */
export function botSideScore(evaluation: Evaluation, botToMove: boolean): number {
  const sign = botToMove ? 1 : -1;
  if (evaluation.mateIn !== undefined) {
    return sign * (evaluation.mateIn > 0 ? Number.MAX_SAFE_INTEGER : -Number.MAX_SAFE_INTEGER);
  }
  return sign * (evaluation.evalCp ?? 0);
}

/** Does the bot accept, given the evaluation and the position? */
export function botAcceptsDraw(evaluation: Evaluation, botToMove: boolean, fen: string): boolean {
  return isDrawableMaterial(fen) && botSideScore(evaluation, botToMove) <= DRAW_ACCEPT_MAX_CP;
}

/** An offer at `ply` within DRAW_REPEAT_PLIES of the last declined one (at `declinedAtPly`). */
export function isRepeatOffer(ply: number, declinedAtPly: number | undefined): boolean {
  return declinedAtPly !== undefined && ply - declinedAtPly <= DRAW_REPEAT_PLIES;
}
