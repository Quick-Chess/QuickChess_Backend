/**
 * Playing styles (GitHub issue #141): which of the engine's best lines a character plays.
 *
 * The engine's own choice (its `bestmove`) is the anchor. At the weak levels that choice already
 * carries the level's deliberate mistakes (Skill Level / UCI_Elo), so the style only swaps it for
 * another line whose score is within the character's tolerance of the anchor, above or below.
 * The style changes HOW a character plays, not how well; the calibration (#148) measures the
 * strength with the styles on.
 *
 * Mates are never touched: when the anchor mates or gets mated, it is played. Lines without a
 * centipawn score (a mate line) are never chosen instead of it.
 *
 * Pure: the move features come from game/chess-rules.ts (the engine never imports chess.js) and
 * the randomness from a seed, so the same game, position and lines always give the same move.
 */
import type { MoveFeatures } from '../game/chess-rules.js';
import type { BotStyle } from './characters.js';
import type { EngineLine } from './types.js';

/** How many lines a styled character asks the engine for. */
export const STYLE_MULTI_PV = 4;

/** The weight of the anchor against an equally-styled alternative (the engine's choice is favoured). */
const ANCHOR_WEIGHT = 1.5;

/** How much a style likes a move (≥ 0.25: a style never rules a move out completely). */
export function styleWeight(style: BotStyle, move: MoveFeatures): number {
  const capture = move.captured > 0;
  const quiet = !capture && !move.check;
  const evenTrade = capture && Math.abs(move.captured - move.mover) <= 1;
  let weight = 1;
  switch (style) {
    case 'aggressive':
      weight += (move.check ? 1 : 0) + (capture ? 0.6 : 0) + (move.pawnTowardKing ? 0.8 : 0);
      break;
    case 'solid':
      weight += (evenTrade ? 1 : 0) + (move.castle ? 1 : 0) - (move.pawnTowardKing ? 0.5 : 0);
      break;
    case 'tactical':
      weight += (move.check ? 1.2 : 0) + (capture ? 0.8 : 0);
      break;
    case 'positional':
      weight += quiet ? 1 : 0;
      break;
    case 'balanced':
      break;
  }
  return Math.max(0.25, weight);
}

/** A 32-bit FNV-1a hash of `text`: the seed of a game and position. */
export function hashSeed(text: string): number {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** One number in [0, 1) from a seed (mulberry32's first draw). */
export function seededRandom(seed: number): number {
  let t = (seed + 0x6d2b79f5) >>> 0;
  t = Math.imul(t ^ (t >>> 15), t | 1);
  t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
  return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
}

export interface StyleChoice {
  /** The engine's `bestmove`. */
  anchor: string;
  /** The engine's best lines (STYLE_MULTI_PV of them). */
  lines: readonly EngineLine[];
  style: BotStyle;
  toleranceCp: number;
  /** Describes candidate moves in the current position (chess-rules.describeUciMoves). */
  describe: (candidates: readonly string[]) => MoveFeatures[] | null;
  /** e.g. hashSeed(`${gameId}:${botMoveToken(game)}`). */
  seed: number;
}

/** The move the character plays: the anchor, or a styled alternative within the tolerance. */
export function chooseStyledMove({
  anchor,
  lines,
  style,
  toleranceCp,
  describe,
  seed,
}: StyleChoice): string {
  if (style === 'balanced' || toleranceCp <= 0) return anchor;
  const anchorLine = lines.find((line) => line.uciMove === anchor);
  // The anchor's score is unknown or a mate: play it.
  if (anchorLine?.evalCp === undefined || anchorLine.mateIn !== undefined) return anchor;

  const others = lines.filter(
    (line) =>
      line.uciMove !== anchor &&
      line.mateIn === undefined &&
      line.evalCp !== undefined &&
      Math.abs(line.evalCp - anchorLine.evalCp!) <= toleranceCp,
  );
  if (others.length === 0) return anchor;

  const candidates = [anchor, ...others.map((line) => line.uciMove)];
  const features = describe(candidates);
  if (!features) return anchor; // can't describe them (never expected): the engine's choice

  const weights = features.map(
    (move, index) => styleWeight(style, move) * (index === 0 ? ANCHOR_WEIGHT : 1),
  );
  const total = weights.reduce((sum, weight) => sum + weight, 0);
  let pick = seededRandom(seed) * total;
  for (let index = 0; index < candidates.length; index += 1) {
    pick -= weights[index]!;
    if (pick < 0) return candidates[index]!;
  }
  return anchor;
}
