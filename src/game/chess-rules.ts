/**
 * Chess rules — the only file that uses the chess.js library. Everything else works with plain
 * data (FEN strings and move objects) and ChessPosition.
 */
import { Chess, validateFen, type Square as ChessSquare } from 'chess.js';
import {
  STARTING_FEN,
  type ChessMove,
  type Color,
  type GameResult,
  type MoveRequest,
  type PromotionPiece,
} from './types.js';

export type MoveResult =
  | {
      legal: true;
      move: ChessMove;
      fen: string;
      turn: Color;
      /** Set when this move ended the game (checkmate, stalemate or an automatic draw). */
      ending: GameResult | null;
    }
  | { legal: false; reason: string };

function parseChessJsColor(c: 'w' | 'b'): Color {
  return c === 'w' ? 'white' : 'black';
}

/**
 * Can `color` still possibly checkmate in this position? Used when the opponent runs out of
 * time: running out of time is a loss only if the other side could still win; otherwise draw.
 *
 * Under FIDE Article 6.9, `color` cannot win if the position is insufficient material
 * (including same-coloured bishops), or with a lone king, or with king and a single bishop
 * or knight against a lone king. Every other case counts as "can checkmate".
 */
export function canCheckmate(fen: string, color: Color): boolean {
  const c = color === 'white' ? 'w' : 'b';
  const pieces = new Chess(fen)
    .board()
    .flat()
    .filter((square) => square !== null && square.type !== 'k');

  const own = pieces.filter((p) => p!.color === c);
  const opponentHasOnlyKing = pieces.length === own.length;

  if (own.length === 0) return false;
  if (own.length === 1 && (own[0]!.type === 'b' || own[0]!.type === 'n') && opponentHasOnlyKing) {
    return false;
  }
  if (pieces.length === 2 && pieces.every((p) => p!.type === 'b')) {
    const bishopColors: number[] = [];
    const board = new Chess(fen).board();
    for (let r = 0; r < 8; r++) {
      for (let f = 0; f < 8; f++) {
        if (board[r]?.[f]?.type === 'b') bishopColors.push((r + f) % 2);
      }
    }
    if (bishopColors.length === 2 && bishopColors[0] === bishopColors[1]) return false;
  }
  return true;
}

/**
 * Did the last move end the game? Checked in this order (a checkmate on the move that would
 * also be the 50th quiet move is still a checkmate):
 *   checkmate                → the mover wins
 *   stalemate                → draw (the side to move has no legal move but is not in check)
 *   insufficient material    → draw (neither side can ever checkmate, e.g. king vs king)
 *   threefold repetition     → draw (the same position for the third time)
 *   fifty-move rule          → draw (50 moves by each side without a capture or pawn move)
 * All of these end the game automatically; nobody has to claim them.
 */
function getEndingAfterMove(chess: Chess, mover: Color): GameResult | null {
  if (chess.isCheckmate()) return { winner: mover, reason: 'checkmate' };
  if (chess.isStalemate()) return { winner: null, reason: 'stalemate' };
  if (chess.isInsufficientMaterial()) return { winner: null, reason: 'insufficient_material' };
  if (chess.isThreefoldRepetition()) return { winner: null, reason: 'threefold_repetition' };
  if (chess.isDrawByFiftyMoves()) return { winner: null, reason: 'fifty_move_rule' };
  return null;
}

/**
 * One game's board, kept for the whole game: the position and every earlier position (which
 * repetition draws need). Checking a move takes the same time however long the game is.
 */
export class ChessPosition {
  private readonly chess: Chess;

  constructor(fen: string = STARTING_FEN) {
    this.chess = new Chess(fen);
  }

  /**
   * Play the move if it is legal. Returns the new position (and how the game ended, if it did),
   * or why the move is not legal; an illegal move leaves the board unchanged.
   * Does not know about players or turns of the game; the caller checks those first.
   */
  tryMove(request: MoveRequest): MoveResult {
    // A pawn reaching the last rank must say what it becomes. chess.js would just call the
    // move illegal; a precise reason helps the browser ask the player which piece they want.
    const needsPromotion = this.chess
      .moves({ square: request.from as ChessSquare, verbose: true })
      .some((m) => m.to === request.to && m.promotion !== undefined);
    if (needsPromotion && !request.promotion) {
      return { legal: false, reason: 'This move needs a promotion piece (q, r, b or n)' };
    }

    try {
      const move = this.chess.move({
        from: request.from,
        to: request.to,
        ...(needsPromotion && { promotion: request.promotion }),
      });
      return {
        legal: true,
        move: {
          color: parseChessJsColor(move.color),
          from: move.from,
          to: move.to,
          ...(move.promotion && { promotion: move.promotion as PromotionPiece }),
          san: move.san,
        },
        fen: this.chess.fen(),
        turn: parseChessJsColor(this.chess.turn()),
        ending: getEndingAfterMove(this.chess, parseChessJsColor(move.color)),
      };
    } catch {
      // chess.js throws on any illegal move (wrong piece movement, leaves own king in check,
      // empty square, ...) without changing the board.
      return { legal: false, reason: `${request.from}-${request.to} is not a legal move` };
    }
  }

  /**
   * Take back the last `plies` moves (a takeback in a bot game, #94). The earlier positions and
   * their repetition counts are kept exactly as if those moves had never been played, so
   * threefold repetition is still right afterwards. Throws if fewer moves were played.
   */
  undo(plies: number): { fen: string; turn: Color } {
    if (!Number.isInteger(plies) || plies < 1 || plies > this.chess.history().length) {
      throw new RangeError(`Can't take back ${plies} moves`);
    }
    for (let i = 0; i < plies; i++) this.chess.undo();
    return { fen: this.chess.fen(), turn: parseChessJsColor(this.chess.turn()) };
  }
}

// ── For the chess engine (GitHub issue #59) ─────────────────────────────────
// The engine (src/engine/) never imports chess.js: it asks these helpers instead.

/** A move in UCI notation: from, to and an optional promotion piece, e.g. e2e4 or e7e8q. */
const UCI_MOVE = /^[a-h][1-8][a-h][1-8][qrbn]?$/;

/** Is this a valid position in FEN, as chess.js would produce it? (Checked before it reaches the engine.) */
export function isValidFen(fen: string): boolean {
  return validateFen(fen).ok;
}

/**
 * The position after `moves` (UCI) from `fen`, or null if `fen` is invalid or any move is
 * illegal there.
 */
function playUciMoves(fen: string, moves: readonly string[]): Chess | null {
  if (!isValidFen(fen)) return null;
  const chess = new Chess(fen);
  for (const uci of moves) {
    if (!UCI_MOVE.test(uci)) return null;
    try {
      chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
    } catch {
      return null;
    }
  }
  return chess;
}

/**
 * The index of the first move of `moves` that is not a legal UCI move where it is played, or -1
 * when all are (GitHub issue #252). Replays the game once: checking each move with
 * isLegalUciMove would replay it from the start for every move, quadratic in the game's length.
 * As strict as isLegalUciMove: a malformed move or a wrong promotion suffix (e7e5q) is illegal.
 * An invalid `fen` makes the first move illegal (0), or -1 with no moves.
 */
export function firstIllegalUciMove(fen: string, moves: readonly string[]): number {
  if (moves.length === 0) return -1;
  if (!isValidFen(fen)) return 0;
  const chess = new Chess(fen);
  for (const [index, uci] of moves.entries()) {
    if (!UCI_MOVE.test(uci)) return index;
    try {
      // chess.js ignores a promotion piece on a move that doesn't promote: compare the move it
      // played, in UCI, with the one asked for.
      const played = chess.move({ from: uci.slice(0, 2), to: uci.slice(2, 4), promotion: uci[4] });
      if (played.lan !== uci) return index;
    } catch {
      return index;
    }
  }
  return -1;
}

/** Is `uci` a legal move after `moves` from `fen`? (Engine answers are checked with this.) */
export function isLegalUciMove(fen: string, moves: readonly string[], uci: string): boolean {
  const chess = playUciMoves(fen, moves);
  if (!chess || !UCI_MOVE.test(uci)) return false;
  return legalUciMovesOf(chess).includes(uci);
}

/** Every legal move after `moves` from `fen`, in UCI, sorted (empty if the game is over or the input is invalid). */
export function legalUciMoves(fen: string, moves: readonly string[] = []): string[] {
  const chess = playUciMoves(fen, moves);
  return chess ? legalUciMovesOf(chess) : [];
}

function legalUciMovesOf(chess: Chess): string[] {
  return chess
    .moves({ verbose: true })
    .map((m) => `${m.from}${m.to}${m.promotion ?? ''}`)
    .sort();
}

/** What a candidate move does, for the bot characters' playing styles (GitHub issue #141). */
export interface MoveFeatures {
  uci: string;
  /** Gives check (or mate). */
  check: boolean;
  /** The captured piece's value (pawn 1, knight and bishop 3, rook 5, queen 9); 0 = no capture. */
  captured: number;
  /** The moving piece's value (king 0). */
  mover: number;
  castle: boolean;
  /** A pawn moving forward on a file within one of the enemy king's (a pawn storm). */
  pawnTowardKing: boolean;
}

const PIECE_VALUES: Record<string, number> = { p: 1, n: 3, b: 3, r: 5, q: 9, k: 0 };

/**
 * The features of each of `candidates` (UCI) after `moves` from `fen`, in the same order; null if
 * the position is invalid or any candidate is illegal there.
 */
export function describeUciMoves(
  fen: string,
  moves: readonly string[],
  candidates: readonly string[],
): MoveFeatures[] | null {
  const chess = playUciMoves(fen, moves);
  if (!chess) return null;
  const legal = new Map(
    chess.moves({ verbose: true }).map((m) => [`${m.from}${m.to}${m.promotion ?? ''}`, m]),
  );
  const enemyKing = chess
    .board()
    .flat()
    .find((square) => square?.type === 'k' && square.color !== chess.turn());
  const enemyKingFile = enemyKing ? enemyKing.square.charCodeAt(0) : undefined;

  const features: MoveFeatures[] = [];
  for (const uci of candidates) {
    const move = legal.get(uci);
    if (!move) return null;
    features.push({
      uci,
      check: move.san.includes('+') || move.san.includes('#'),
      captured: move.captured ? PIECE_VALUES[move.captured]! : 0,
      mover: PIECE_VALUES[move.piece]!,
      castle: move.isKingsideCastle() || move.isQueensideCastle(),
      pawnTowardKing:
        move.piece === 'p' &&
        enemyKingFile !== undefined &&
        Math.abs(move.to.charCodeAt(0) - enemyKingFile) <= 1,
    });
  }
  return features;
}
