/**
 * Choosing the load-test players' moves (GitHub issue #257). Pure: the scenarios pass in the
 * legal moves (from chess.js) and a random number source, and the unit tests check both.
 */

export interface LegalMove {
  from: string;
  to: string;
  promotion?: string;
}

/** A played move as the server sends it in game_state (from, to, promotion). */
export interface ServerMove {
  from: string;
  to: string;
  promotion?: string;
}

/** A random-number source returning numbers in [0, 1). */
export type Random = () => number;

/** mulberry32: a small seeded generator, so a run can be repeated with the same SEED. */
export function seededRandom(seed: number): Random {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** One of the legal moves, at random; undefined when there is none (the game is over). */
export function pickMove(legal: readonly LegalMove[], random: Random): LegalMove | undefined {
  if (legal.length === 0) return undefined;
  const move = legal[Math.min(legal.length - 1, Math.floor(random() * legal.length))]!;
  return move.promotion ? { from: move.from, to: move.to, promotion: move.promotion } : move;
}

/** A pause between `minMs` and `maxMs` (both included, whole milliseconds). */
export function thinkMs(minMs: number, maxMs: number, random: Random): number {
  if (maxMs < minMs) throw new Error(`Think time ${minMs}–${maxMs} ms: the maximum is lower`);
  return minMs + Math.floor(random() * (maxMs - minMs + 1));
}

/**
 * The moves of `played` that a local board with `known` moves has not seen yet: the server's
 * list grows one move at a time (and shrinks only on a takeback, which the load test never asks
 * for).
 */
export function newMoves(played: readonly ServerMove[], known: number): ServerMove[] {
  if (known > played.length) {
    throw new Error(`The server has ${played.length} moves, the local board ${known}`);
  }
  return played.slice(known);
}
