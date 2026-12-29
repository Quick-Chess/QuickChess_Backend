/**
 * The UCI text protocol, as pure functions (GitHub issue #59): building the commands we send and
 * parsing the lines Stockfish answers. No processes here, so all of it is unit-tested directly.
 *
 * Safety: only commands built here are written to the engine. A position is checked by
 * chess-rules.ts (a valid FEN, legal moves) and by the strict patterns below (no newlines or
 * other characters that could start a second command), so nothing a user typed can reach it.
 * Engine output is matched against strict patterns; anything else is ignored or, if it is the
 * answer itself, treated as a failure.
 */
import { firstIllegalUciMove, isValidFen } from '../game/chess-rules.js';
import {
  EngineRequestError,
  type EngineInfo,
  type EngineLine,
  type EngineStrength,
  type SearchRequest,
} from './types.js';

/** A line longer than this is garbage: the process is replaced. */
export const MAX_LINE_LENGTH = 4096;

const UCI_MOVE = /^[a-h][1-8][a-h][1-8][qrbn]?$/;
// The characters a FEN can contain, on one line: pieces, digits, '/', side, castling, en passant
// and the counters. chess-rules.ts checks that it is a real position.
const FEN_CHARACTERS = /^[pnbrqkPNBRQK1-8/]+ [wb] (?:-|[KQkq]{1,4}) (?:-|[a-h][36]) \d+ \d+$/;

export const MAX_MULTI_PV = 5;
const SKILL_LEVEL = { min: 0, max: 20 };
const MAX_DEPTH = 99;

/** Every command for one search, in order. Throws EngineRequestError (nothing sent) if invalid. */
export function buildSearchCommands(
  request: SearchRequest,
  movetimeMs: number,
  info: EngineInfo | undefined,
): string[] {
  const moves = request.moves ?? [];
  if (!FEN_CHARACTERS.test(request.fen) || !isValidFen(request.fen)) {
    throw new EngineRequestError('Not a valid position (FEN)');
  }
  // One replay of the game (#252): checking each move from the start was quadratic.
  const illegal = firstIllegalUciMove(request.fen, moves);
  if (illegal !== -1) throw new EngineRequestError(`Move ${illegal + 1} is not a legal UCI move`);
  const multiPv = request.multiPv ?? 1;
  if (!Number.isInteger(multiPv) || multiPv < 1 || multiPv > MAX_MULTI_PV) {
    throw new EngineRequestError(`multiPv must be 1–${MAX_MULTI_PV}`);
  }

  const go = [`go movetime ${movetimeMs}`];
  if (request.depth !== undefined)
    go.push(`depth ${checkedInteger('depth', request.depth, 1, MAX_DEPTH)}`);
  if (request.nodes !== undefined) {
    go.push(`nodes ${checkedInteger('nodes', request.nodes, 1, Number.MAX_SAFE_INTEGER)}`);
  }

  return [
    ...strengthCommands(request.strength, info),
    `setoption name MultiPV value ${multiPv}`,
    `position fen ${request.fen}${moves.length > 0 ? ` moves ${moves.join(' ')}` : ''}`,
    go.join(' '),
  ];
}

/** The options for a strength; full strength resets both, so one search never inherits another's. */
function strengthCommands(
  strength: EngineStrength | undefined,
  info: EngineInfo | undefined,
): string[] {
  if (strength && 'elo' in strength) {
    const range = info?.elo;
    if (!range) throw new EngineRequestError('This engine has no Elo setting');
    const elo = checkedInteger('elo', strength.elo, range.min, range.max);
    return [
      `setoption name Skill Level value ${SKILL_LEVEL.max}`,
      'setoption name UCI_LimitStrength value true',
      `setoption name UCI_Elo value ${elo}`,
    ];
  }
  const skill = strength
    ? checkedInteger('skillLevel', strength.skillLevel, SKILL_LEVEL.min, SKILL_LEVEL.max)
    : SKILL_LEVEL.max;
  return [
    'setoption name UCI_LimitStrength value false',
    `setoption name Skill Level value ${skill}`,
  ];
}

function checkedInteger(name: string, value: number, min: number, max: number): number {
  if (!Number.isInteger(value) || value < min || value > max) {
    throw new EngineRequestError(`${name} must be an integer from ${min} to ${max}`);
  }
  return value;
}

// ── Parsing ──────────────────────────────────────────────────────────────────

/** `id name Stockfish 17` → "Stockfish 17". */
export function parseIdName(line: string): string | undefined {
  const match = /^id name ([\x20-\x7e]{1,100})$/.exec(line);
  return match?.[1]?.trim();
}

/** `option name UCI_Elo type spin default 1320 min 1320 max 3190` → { min, max }. */
export function parseEloOption(line: string): { min: number; max: number } | undefined {
  const match = /^option name UCI_Elo type spin default \d+ min (\d+) max (\d+)$/.exec(line);
  if (!match) return undefined;
  const min = Number(match[1]);
  const max = Number(match[2]);
  return min > 0 && max >= min ? { min, max } : undefined;
}

/**
 * An `info … multipv N score cp|mate X … pv m1 m2 …` line → that line's state, or undefined for
 * every other info line (currmove, string, hashfull, lines without a pv).
 */
export function parseInfoLine(line: string): EngineLine | undefined {
  if (!line.startsWith('info ')) return undefined;
  const tokens = line.split(' ');
  let depth: number | undefined;
  let nodes: number | undefined;
  let rank = 1;
  let evalCp: number | undefined;
  let mateIn: number | undefined;
  let pv: string[] | undefined;

  for (let i = 1; i < tokens.length; i++) {
    const token = tokens[i];
    const next = tokens[i + 1];
    if (token === 'depth') depth = toInteger(next);
    else if (token === 'nodes') nodes = toCount(next);
    else if (token === 'multipv') rank = toInteger(next) ?? rank;
    else if (token === 'score') {
      const value = toInteger(tokens[i + 2]);
      if (next === 'cp') evalCp = value;
      else if (next === 'mate') mateIn = value;
      i += 2;
      continue;
    } else if (token === 'pv') {
      pv = tokens.slice(i + 1);
      break;
    } else continue;
    i += 1;
  }

  if (depth === undefined || pv === undefined || pv.length === 0) return undefined;
  if (!pv.every((move) => UCI_MOVE.test(move))) return undefined;
  if (evalCp === undefined && mateIn === undefined) return undefined;
  return {
    rank,
    uciMove: pv[0]!,
    pv,
    depth,
    ...(nodes !== undefined && { nodes }),
    ...(evalCp !== undefined && { evalCp }),
    ...(mateIn !== undefined && { mateIn }),
  };
}

/** A non-negative count of up to 15 digits (nodes can pass 10^9 on long searches). */
function toCount(token: string | undefined): number | undefined {
  if (token === undefined || !/^\d{1,15}$/.test(token)) return undefined;
  return Number(token);
}

function toInteger(token: string | undefined): number | undefined {
  if (token === undefined || !/^-?\d{1,9}$/.test(token)) return undefined;
  return Number(token);
}

/**
 * `bestmove e2e4 [ponder e7e5]` → { move: 'e2e4' }; `bestmove (none)` (no legal move) →
 * { move: null }; anything else → undefined (not a bestmove line).
 */
export function parseBestMove(line: string): { move: string | null } | undefined {
  const match = /^bestmove (\S+)(?: ponder \S+)?$/.exec(line);
  if (!match) return undefined;
  const move = match[1]!;
  if (move === '(none)' || move === '0000') return { move: null };
  return UCI_MOVE.test(move) ? { move } : undefined;
}

/**
 * Splits a process's output into lines. Returns false (and keeps nothing) when a line grows past
 * MAX_LINE_LENGTH: the output is garbage and the process must be replaced.
 */
export class LineSplitter {
  private buffer = '';

  constructor(private readonly onLine: (line: string) => void) {}

  push(chunk: string): boolean {
    this.buffer += chunk;
    let newline = this.buffer.indexOf('\n');
    while (newline !== -1) {
      const line = this.buffer.slice(0, newline).replace(/\r$/, '');
      this.buffer = this.buffer.slice(newline + 1);
      if (line.length > MAX_LINE_LENGTH) return this.overflow();
      if (line.length > 0) this.onLine(line);
      newline = this.buffer.indexOf('\n');
    }
    return this.buffer.length > MAX_LINE_LENGTH ? this.overflow() : true;
  }

  private overflow(): false {
    this.buffer = '';
    return false;
  }
}
