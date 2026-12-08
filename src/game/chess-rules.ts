/**
 * Chess rules — the only file that uses the chess.js library.
 *
 * Everything else works with plain data (FEN strings and move objects), so chess.js could
 * be replaced without touching services or the WebSocket code.
 */
import { Chess, type Square as ChessSquare } from 'chess.js';
import type { ChessMove, Color, GameResult, MoveRequest, PromotionPiece } from './types.js';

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

function toColor(c: 'w' | 'b'): Color {
  return c === 'w' ? 'white' : 'black';
}

/**
 * Can `color` still possibly checkmate in this position? Used when the opponent runs out of
 * time: running out of time is a loss only if the other side could still win; otherwise draw.
 *
 * Conservative version of the rule: `color` cannot win with a lone king, or with king and a
 * single bishop or knight against a lone king. Every other case counts as "can checkmate".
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
function endingAfterMove(chess: Chess, mover: Color): GameResult | null {
  if (chess.isCheckmate()) return { winner: mover, reason: 'checkmate' };
  if (chess.isStalemate()) return { winner: null, reason: 'stalemate' };
  if (chess.isInsufficientMaterial()) return { winner: null, reason: 'insufficient_material' };
  if (chess.isThreefoldRepetition()) return { winner: null, reason: 'threefold_repetition' };
  if (chess.isDrawByFiftyMoves()) return { winner: null, reason: 'fifty_move_rule' };
  return null;
}

/**
 * Try a move after the moves in `history` were played from `startFen`.
 * Returns the new position (and how the game ended, if it did), or why the move is not legal.
 * Does not know about players or turns of the game; the caller checks those first.
 *
 * The whole game is replayed (not just the last position) because repetition draws depend on
 * earlier positions. A few hundred moves replay in well under a millisecond.
 */
export function tryMove(
  startFen: string,
  history: MoveRequest[],
  request: MoveRequest,
): MoveResult {
  const chess = new Chess(startFen);
  for (const played of history) {
    chess.move({
      from: played.from,
      to: played.to,
      ...(played.promotion && { promotion: played.promotion }),
    });
  }

  // A pawn reaching the last rank must say what it becomes. chess.js would just call the
  // move illegal; a precise reason helps the browser ask the player which piece they want.
  const needsPromotion = chess
    .moves({ square: request.from as ChessSquare, verbose: true })
    .some((m) => m.to === request.to && m.promotion !== undefined);
  if (needsPromotion && !request.promotion) {
    return { legal: false, reason: 'This move needs a promotion piece (q, r, b or n)' };
  }

  try {
    const move = chess.move({
      from: request.from,
      to: request.to,
      ...(needsPromotion && { promotion: request.promotion }),
    });
    return {
      legal: true,
      move: {
        color: toColor(move.color),
        from: move.from,
        to: move.to,
        ...(move.promotion && { promotion: move.promotion as PromotionPiece }),
        san: move.san,
      },
      fen: chess.fen(),
      turn: toColor(chess.turn()),
      ending: endingAfterMove(chess, toColor(move.color)),
    };
  } catch {
    // chess.js throws on any illegal move (wrong piece movement, leaves own king in check,
    // empty square, ...).
    return { legal: false, reason: `${request.from}-${request.to} is not a legal move` };
  }
}
