import { describe, expect, it } from '@jest/globals';
import {
  LineSplitter,
  MAX_LINE_LENGTH,
  buildSearchCommands,
  parseBestMove,
  parseEloOption,
  parseIdName,
  parseInfoLine,
} from '../../../src/engine/uci.js';
import { EngineRequestError } from '../../../src/engine/types.js';
import { STARTING_FEN } from '../../support/fake-engine-process.js';

const INFO = { name: 'Stockfish 17', elo: { min: 1320, max: 3190 } };

describe('buildSearchCommands', () => {
  it('full strength by default: resets both strength options, one line, the position and go', () => {
    expect(buildSearchCommands({ fen: STARTING_FEN, movetimeMs: 300 }, 300, INFO)).toEqual([
      'setoption name UCI_LimitStrength value false',
      'setoption name Skill Level value 20',
      'setoption name MultiPV value 1',
      `position fen ${STARTING_FEN}`,
      'go movetime 300',
    ]);
  });

  it('an Elo, the moves since the FEN, MultiPV, depth and nodes', () => {
    const commands = buildSearchCommands(
      {
        fen: STARTING_FEN,
        moves: ['e2e4', 'e7e5'],
        movetimeMs: 400,
        strength: { elo: 1650 },
        multiPv: 3,
        depth: 12,
        nodes: 50000,
      },
      400,
      INFO,
    );
    expect(commands).toEqual([
      'setoption name Skill Level value 20',
      'setoption name UCI_LimitStrength value true',
      'setoption name UCI_Elo value 1650',
      'setoption name MultiPV value 3',
      `position fen ${STARTING_FEN} moves e2e4 e7e5`,
      'go movetime 400 depth 12 nodes 50000',
    ]);
  });

  it('a skill level (the levels below the Elo range)', () => {
    const commands = buildSearchCommands(
      { fen: STARTING_FEN, movetimeMs: 50, strength: { skillLevel: 3 } },
      50,
      INFO,
    );
    expect(commands.slice(0, 2)).toEqual([
      'setoption name UCI_LimitStrength value false',
      'setoption name Skill Level value 3',
    ]);
  });

  it.each([
    ['a second command after a newline', `${STARTING_FEN}\nquit`],
    ['a command in place of the FEN', 'quit'],
    ['characters a FEN never has', 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBNR w KQkq - 0 1; rm'],
    ['an impossible position', 'rnbqkbnr/pppppppp/8/8/8/8/PPPPPPPP/RNBQKBN w KQkq - 0 1'],
    ['an empty string', ''],
  ])('refuses %s before anything is sent', (_case, fen) => {
    expect(() => buildSearchCommands({ fen, movetimeMs: 100 }, 100, INFO)).toThrow(
      EngineRequestError,
    );
  });

  it.each([
    ['an illegal move', ['e2e5']],
    ['a move with a newline', ['e2e4\nquit']],
    ['a move that is legal only later', ['e7e5']],
    ['text', ['go infinite']],
    ['a needless promotion suffix', ['e2e4q']],
    ['a move after mate', ['f2f3', 'e7e5', 'g2g4', 'd8h4', 'a2a3']],
  ])('refuses %s in the moves', (_case, moves) => {
    expect(() =>
      buildSearchCommands({ fen: STARTING_FEN, moves, movetimeMs: 100 }, 100, INFO),
    ).toThrow(EngineRequestError);
  });

  it('names the first illegal move (counted from 1), wherever it is (#252)', () => {
    const build = (moves: string[]) => () =>
      buildSearchCommands({ fen: STARTING_FEN, moves, movetimeMs: 100 }, 100, INFO);
    expect(build(['e2e5'])).toThrow('Move 1 is not a legal UCI move');
    expect(build(['e2e4', 'e7e5', 'e4e5', 'e5e4'])).toThrow('Move 3 is not a legal UCI move');
    expect(build(['e2e4', 'e7e5', 'g1f3', 'go'])).toThrow('Move 4 is not a legal UCI move');
  });

  it('a long game: all its moves go in the position command, checked in one replay (#252)', () => {
    const moves = Array.from({ length: 300 }, (_, i) => ['g1f3', 'g8f6', 'f3g1', 'f6g8'][i % 4]!);
    const started = performance.now();
    const commands = buildSearchCommands({ fen: STARTING_FEN, moves, movetimeMs: 100 }, 100, INFO);
    expect(performance.now() - started).toBeLessThan(300);
    expect(commands).toContain(`position fen ${STARTING_FEN} moves ${moves.join(' ')}`);
  });

  it.each([
    ['multiPv 0', { multiPv: 0 }],
    ['multiPv 6', { multiPv: 6 }],
    ['an Elo below the range', { strength: { elo: 1000 } }],
    ['an Elo above the range', { strength: { elo: 4000 } }],
    ['a fractional Elo', { strength: { elo: 1500.5 } }],
    ['skill level 21', { strength: { skillLevel: 21 } }],
    ['depth 0', { depth: 0 }],
    ['negative nodes', { nodes: -1 }],
  ])('refuses %s', (_case, extra) => {
    expect(() =>
      buildSearchCommands({ fen: STARTING_FEN, movetimeMs: 100, ...extra }, 100, INFO),
    ).toThrow(EngineRequestError);
  });

  it('refuses an Elo when the engine reported no Elo range', () => {
    expect(() =>
      buildSearchCommands({ fen: STARTING_FEN, movetimeMs: 100, strength: { elo: 1500 } }, 100, {
        name: 'x',
      }),
    ).toThrow('no Elo setting');
  });
});

describe('parsing engine output', () => {
  it('the engine name', () => {
    expect(parseIdName('id name Stockfish 17')).toBe('Stockfish 17');
    expect(parseIdName('id author someone')).toBeUndefined();
  });

  it('the UCI_Elo range', () => {
    expect(parseEloOption('option name UCI_Elo type spin default 1320 min 1320 max 3190')).toEqual({
      min: 1320,
      max: 3190,
    });
    expect(
      parseEloOption('option name UCI_Elo type spin default 1320 min 3000 max 1000'),
    ).toBeUndefined();
    expect(
      parseEloOption('option name Hash type spin default 16 min 1 max 33554432'),
    ).toBeUndefined();
  });

  it('info lines with a score and a pv', () => {
    expect(
      parseInfoLine('info depth 14 seldepth 20 multipv 2 score cp -35 nodes 9 nps 1 pv g1f3 b8c6'),
    ).toEqual({
      rank: 2,
      uciMove: 'g1f3',
      pv: ['g1f3', 'b8c6'],
      depth: 14,
      nodes: 9,
      evalCp: -35,
    });
    expect(parseInfoLine('info depth 9 score mate -3 upperbound pv e1e2')).toEqual({
      rank: 1,
      uciMove: 'e1e2',
      pv: ['e1e2'],
      depth: 9,
      mateIn: -3,
    });
  });

  it('nodes (#95): large counts kept; missing or not a number left out', () => {
    const line = (nodes: string) => `info depth 20 score cp 5 nodes ${nodes} nps 1 pv e2e4`;
    expect(parseInfoLine(line('12345678901'))?.nodes).toBe(12_345_678_901);
    expect(parseInfoLine(line('abc'))).not.toHaveProperty('nodes');
    expect(parseInfoLine(line('-5'))).not.toHaveProperty('nodes');
    expect(parseInfoLine('info depth 3 score cp 5 pv e2e4')).not.toHaveProperty('nodes');
  });

  it.each([
    'info depth 1 currmove e2e4 currmovenumber 1',
    'info string NNUE evaluation using nn.nnue',
    'info depth 5 score cp 10 nodes 100',
    'info depth 5 pv e2e4',
    'info depth 5 score cp 10 pv e2e4 hello',
    'info depth abc score cp 10 pv e2e4',
    'bestmove e2e4',
  ])('ignores %s', (line) => {
    expect(parseInfoLine(line)).toBeUndefined();
  });

  it('bestmove lines', () => {
    expect(parseBestMove('bestmove e7e8q ponder d2d1')).toEqual({ move: 'e7e8q' });
    expect(parseBestMove('bestmove e2e4')).toEqual({ move: 'e2e4' });
    expect(parseBestMove('bestmove (none)')).toEqual({ move: null });
    expect(parseBestMove('bestmove 0000')).toEqual({ move: null });
    expect(parseBestMove('bestmove e2e9')).toBeUndefined();
    expect(parseBestMove('info depth 1 pv e2e4')).toBeUndefined();
  });
});

describe('LineSplitter', () => {
  it('joins chunks into lines, drops empty lines and Windows line ends', () => {
    const lines: string[] = [];
    const splitter = new LineSplitter((line) => lines.push(line));
    expect(splitter.push('id na')).toBe(true);
    expect(splitter.push('me Stockfish\r\n\nuci')).toBe(true);
    expect(splitter.push('ok\n')).toBe(true);
    expect(lines).toEqual(['id name Stockfish', 'uciok']);
  });

  it('reports garbage: a line longer than the limit, with or without its newline', () => {
    const lines: string[] = [];
    expect(
      new LineSplitter((line) => lines.push(line)).push(`${'x'.repeat(MAX_LINE_LENGTH + 1)}\n`),
    ).toBe(false);
    expect(new LineSplitter((line) => lines.push(line)).push('x'.repeat(MAX_LINE_LENGTH + 1))).toBe(
      false,
    );
    expect(lines).toEqual([]);
  });
});
