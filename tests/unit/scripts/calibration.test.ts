/**
 * Bot strength calibration (GitHub issue #148): the UCI adapter that plays a bot level for
 * fastchess (scripts/calibration/character-player.ts), and the Elo report
 * (scripts/calibration/rating.ts). The adapter runs on the fake engine here; the workflow runs it
 * on real Stockfish.
 */
import { describe, expect, it } from '@jest/globals';
import { CharacterPlayer, clockFor } from '../../../scripts/calibration/character-player.js';
import {
  countResults,
  eloDifference,
  pairingName,
  parsePairing,
  rateLevels,
  report,
  type PairingResult,
} from '../../../scripts/calibration/rating.js';
import { BOT_LEVELS } from '../../../src/engine/strength.js';
import { chooseBotMove, hashSeed, STYLE_MULTI_PV } from '../../../src/engine/style.js';
import { FakeEngine, type FakeEngineScript } from '../../../src/engine/fake-engine.js';
import { describeUciMoves, legalUciMoves } from '../../../src/game/chess-rules.js';
import { STARTING_FEN } from '../../../src/game/types.js';

const MAX_MOVETIME = 1500;

function player(level: number, script: FakeEngineScript = {}) {
  const engine = new FakeEngine(script);
  const bot = new CharacterPlayer({
    level,
    engine,
    maxMovetimeMs: MAX_MOVETIME,
    seedPrefix: 'test',
  });
  return { bot, engine };
}

/** From the start: four lines within 10 cp of each other, and one far worse. */
const OPENING_LINES: FakeEngineScript = {
  move: () => 'e2e4',
  lines: () => [
    { uciMove: 'e2e4', evalCp: 30 },
    { uciMove: 'd2d4', evalCp: 28 },
    { uciMove: 'g1f3', evalCp: 25 },
    { uciMove: 'a2a3', evalCp: -90 },
  ],
};

describe('CharacterPlayer: the UCI handshake and commands', () => {
  it('answers uci with the level and character name, then uciok', async () => {
    const { bot } = player(4);
    expect(await bot.handle('uci')).toEqual([
      'id name L4 Ferris',
      'id author QuickChess calibration (#148)',
      'uciok',
    ]);
    expect(bot.name).toBe('L4 Ferris');
  });

  it('answers isready with readyok (after warming the engine up)', async () => {
    const { bot } = player(4);
    expect(await bot.handle('isready')).toEqual(['readyok']);
    expect(await bot.handle('isready')).toEqual(['readyok']);
  });

  it('ignores setoption, stop, debug, blank and unknown lines', async () => {
    const { bot, engine } = player(4);
    for (const line of [
      'setoption name Hash value 16',
      'setoption name Threads value 1',
      'stop',
      'debug on',
      '',
      '   ',
      'hello',
    ]) {
      expect(await bot.handle(line)).toEqual([]);
    }
    expect(engine.requests).toHaveLength(0);
    expect(bot.done).toBe(false);
  });

  it('quit marks it done', async () => {
    const { bot } = player(4);
    expect(await bot.handle('quit')).toEqual([]);
    expect(bot.done).toBe(true);
  });

  it.each([0, 8, 9, -1, 2.5, Number.NaN])('refuses level %p (only 1–7 are calibrated)', (level) => {
    expect(() => player(level)).toThrow('level must be a whole number from 1 to 7');
  });
});

describe('CharacterPlayer: go', () => {
  it('searches with the level’s settings, as the server does (level 4: UCI_Elo 1500, 300 ms)', async () => {
    const { bot, engine } = player(4);
    await bot.handle('ucinewgame');
    await bot.handle('position startpos moves e2e4 e7e5');
    const answer = await bot.handle('go wtime 60000 btime 60000 winc 600 binc 600');
    expect(answer.at(-1)).toMatch(/^bestmove [a-h][1-8][a-h][1-8][qrbn]?$/);
    expect(engine.requests).toHaveLength(1);
    expect(engine.requests[0]).toMatchObject({
      fen: STARTING_FEN,
      moves: ['e2e4', 'e7e5'],
      movetimeMs: 300,
      strength: { elo: 1500 },
      multiPv: STYLE_MULTI_PV, // Ferris is positional: styled
      priority: 'move',
      gameId: 'test:L4:1',
    });
    expect(engine.requests[0]!.depth).toBeUndefined();
  });

  it.each([1, 2, 3])(
    'level %p (below UCI_Elo’s range) searches at UCI_Elo’s lowest, 1320, for 150 ms, no depth limit',
    async (level) => {
      const { bot, engine } = player(level);
      await bot.handle('position startpos');
      await bot.handle('go wtime 60000 btime 60000 winc 600 binc 600');
      expect(engine.requests[0]).toMatchObject({ strength: { elo: 1320 }, movetimeMs: 150 });
      expect(engine.requests[0]!.depth).toBeUndefined();
    },
  );

  it('level 7 (balanced: style is only a label) asks for one line and plays the engine’s move', async () => {
    const { bot, engine } = player(7, OPENING_LINES);
    await bot.handle('position startpos');
    const answer = await bot.handle('go wtime 60000 btime 60000');
    expect(engine.requests[0]!.multiPv).toBeUndefined();
    expect(engine.requests[0]).toMatchObject({ strength: { elo: 2400 }, movetimeMs: 800 });
    expect(answer).toEqual(['info depth 1 score cp 30 pv e2e4', 'bestmove e2e4']);
  });

  it('a level plays exactly the move the server’s chooseBotMove picks (mistakes and style), with the same kind of seed', async () => {
    const { bot } = player(1, OPENING_LINES);
    for (let game = 1; game <= 40; game += 1) {
      await bot.handle('ucinewgame');
      await bot.handle('position startpos');
      const answer = await bot.handle('go wtime 60000 btime 60000');
      const expected = chooseBotMove({
        anchor: 'e2e4',
        lines: OPENING_LINES.lines!({ fen: STARTING_FEN, movetimeMs: 50 }).map((line, i) => ({
          ...line,
          rank: i + 1,
          pv: [line.uciMove],
          depth: 1,
        })),
        styled: { style: 'aggressive', toleranceCp: 60 },
        mistakeChance: BOT_LEVELS[0]!.mistakeChance,
        describe: (candidates) => describeUciMoves(STARTING_FEN, [], candidates),
        legalMoves: () => legalUciMoves(STARTING_FEN, []),
        seed: hashSeed(`test:L1:${game}:0`),
      });
      expect(answer.at(-1)).toBe(`bestmove ${expected}`);
    }
  });

  it('a styled level without mistakes (4) varies between games but never plays a move outside its tolerance', async () => {
    const { bot } = player(4, OPENING_LINES);
    const played = new Set<string>();
    for (let game = 1; game <= 30; game += 1) {
      await bot.handle('ucinewgame');
      await bot.handle('position startpos');
      played.add((await bot.handle('go wtime 60000 btime 60000')).at(-1)!);
    }
    expect(played.size).toBeGreaterThan(1);
    expect(played).not.toContain('bestmove a2a3');
    for (const move of played)
      expect(['bestmove e2e4', 'bestmove d2d4', 'bestmove g1f3']).toContain(move);
  });

  it('the same game and position always gives the same move (deterministic)', async () => {
    const first = player(1, OPENING_LINES).bot;
    const second = player(1, OPENING_LINES).bot;
    for (const bot of [first, second]) {
      await bot.handle('ucinewgame');
      await bot.handle('position startpos');
    }
    expect(await first.handle('go wtime 60000 btime 60000')).toEqual(
      await second.handle('go wtime 60000 btime 60000'),
    );
  });

  it('levels 1–3 make deliberate mistakes (moves outside the engine’s lines), level 1 the most', async () => {
    const offLine = async (level: number) => {
      const { bot } = player(level, OPENING_LINES);
      let count = 0;
      for (let game = 1; game <= 150; game += 1) {
        await bot.handle('ucinewgame');
        await bot.handle('position startpos');
        const answer = await bot.handle('go wtime 60000 btime 60000');
        const move = answer.at(-1)!.replace('bestmove ', '');
        if (!['e2e4', 'd2d4', 'g1f3', 'a2a3'].includes(move)) {
          count += 1;
          expect(legalUciMoves(STARTING_FEN, [])).toContain(move);
          expect(answer).toEqual([`bestmove ${move}`]); // no score: a mistake has no line
        }
      }
      return count;
    };
    const [one, two, three, four] = [
      await offLine(1),
      await offLine(2),
      await offLine(3),
      await offLine(4),
    ];
    expect(four).toBe(0);
    expect(three).toBeGreaterThan(0);
    expect(two).toBeGreaterThan(three);
    expect(one).toBeGreaterThan(two);
    // About chance × (16 of the 20 moves are off the lines) × 150 games: 42 at level 1.
    expect(one).toBeGreaterThan(20);
    expect(one).toBeLessThan(70);
  }, 30_000);

  it('the info line carries the played move’s own score (fastchess adjudicates on it)', async () => {
    const { bot } = player(4, {
      move: () => 'e2e4',
      lines: () => [
        { uciMove: 'e2e4', evalCp: 30 },
        { uciMove: 'd2d4', evalCp: 0 },
      ],
    });
    for (let game = 1; game <= 30; game += 1) {
      await bot.handle('ucinewgame');
      await bot.handle('position startpos');
      const [info, best] = await bot.handle('go wtime 60000 btime 60000');
      expect([
        ['info depth 1 score cp 30 pv e2e4', 'bestmove e2e4'],
        ['info depth 1 score cp 0 pv d2d4', 'bestmove d2d4'],
      ]).toContainEqual([info, best]);
    }
  });

  it('reports a mate score as "mate N"', async () => {
    const { bot } = player(7, {
      move: () => 'e2e4',
      lines: () => [{ uciMove: 'e2e4', mateIn: 3 }],
    });
    await bot.handle('position startpos');
    expect(await bot.handle('go wtime 60000 btime 60000')).toEqual([
      'info depth 1 score mate 3 pv e2e4',
      'bestmove e2e4',
    ]);
  });

  it('a new game (ucinewgame) gets a new game id and starts from the start position', async () => {
    const { bot, engine } = player(5);
    await bot.handle('ucinewgame');
    await bot.handle('position startpos moves e2e4');
    await bot.handle('go btime 60000 wtime 60000');
    await bot.handle('ucinewgame');
    await bot.handle('go wtime 60000 btime 60000');
    expect(engine.requests.map(({ gameId, moves }) => [gameId, moves])).toEqual([
      ['test:L5:1', ['e2e4']],
      ['test:L5:2', []],
    ]);
  });

  it('understands position fen … moves … (a book that starts from a FEN)', async () => {
    const fen = 'rnbqkbnr/pppp1ppp/8/4p3/4P3/8/PPPP1PPP/RNBQKBNR w KQkq e6 0 2';
    const { bot, engine } = player(4);
    await bot.handle(`position fen ${fen} moves g1f3`);
    await bot.handle('go wtime 60000 btime 5000 winc 0 binc 0');
    expect(engine.requests[0]).toMatchObject({ fen, moves: ['g1f3'] });
    // Black to move after g1f3: its clock (5 s) gives 5000 / 30 = 166 ms, below the level's 300.
    expect(engine.requests[0]!.movetimeMs).toBe(166);
  });

  it('position fen without moves', async () => {
    const fen = '4k3/8/8/8/8/8/4P3/4K3 b - - 0 1';
    const { bot, engine } = player(4);
    await bot.handle(`position fen ${fen}`);
    await bot.handle('go wtime 60000 btime 60000');
    expect(engine.requests[0]).toMatchObject({ fen, moves: [] });
  });

  it('uses the side to move’s clock: short on time, it thinks less (the server’s clock budget)', async () => {
    const { bot, engine } = player(6);
    await bot.handle('position startpos moves e2e4');
    // Black to move with 3 s: 3000 / 30 + 0.8 × 0 = 100 ms (the level's 600 ms would lose on time).
    await bot.handle('go wtime 60000 btime 3000 winc 0 binc 0');
    // White with 3 s left and a 1 s increment: 100 + 800 = 900 → the level's 600 ms.
    await bot.handle('position startpos moves e2e4 e7e5');
    await bot.handle('go wtime 3000 btime 60000 winc 1000 binc 0');
    // Almost no time: never below 50 ms.
    await bot.handle('go wtime 300 btime 60000');
    expect(engine.requests.map(({ movetimeMs }) => movetimeMs)).toEqual([100, 600, 50]);
  });

  it('go without a clock (movetime/infinite) uses the level’s think time', async () => {
    const { bot, engine } = player(5);
    await bot.handle('position startpos');
    await bot.handle('go movetime 5000');
    expect(engine.requests[0]!.movetimeMs).toBe(400);
  });

  it('an engine failure rejects (the launcher then exits, and fastchess -recover restarts it)', async () => {
    const { bot, engine } = player(4);
    await bot.handle('position startpos');
    engine.failNext('crash');
    await expect(bot.handle('go wtime 60000 btime 60000')).rejects.toThrow('fake engine crashed');
  });
});

describe('clockFor', () => {
  it('reads the side’s time and increment', () => {
    const args = ['wtime', '1000', 'btime', '2000', 'winc', '10', 'binc', '20'];
    expect(clockFor(args, 'w')).toEqual({ remainingMs: 1000, incrementMs: 10 });
    expect(clockFor(args, 'b')).toEqual({ remainingMs: 2000, incrementMs: 20 });
  });

  it('defaults: an hour and no increment; a value that is not a number is ignored', () => {
    expect(clockFor([], 'w')).toEqual({ remainingMs: 3_600_000, incrementMs: 0 });
    expect(clockFor(['wtime', 'soon', 'winc'], 'w')).toEqual({
      remainingMs: 3_600_000,
      incrementMs: 0,
    });
  });
});

describe('pairings', () => {
  it('parses a level against an anchor or against another level', () => {
    expect(parsePairing('L4-A1350')).toEqual({ level: 4, opponent: { kind: 'anchor', elo: 1350 } });
    expect(parsePairing(' L2-L3 ')).toEqual({ level: 2, opponent: { kind: 'level', level: 3 } });
    expect(pairingName(parsePairing('L4-A1350'))).toBe('L4-A1350');
    expect(pairingName(parsePairing('L1-L2'))).toBe('L1-L2');
  });

  it.each(['L8-A1350', 'L0-L1', 'L4-A135', 'L4', 'A1350-L4', 'L4-B1350', 'l4-a1350', ''])(
    'refuses %p',
    (text) => {
      expect(() => parsePairing(text)).toThrow('is not a pairing');
    },
  );

  it('refuses a level paired with itself', () => {
    expect(() => parsePairing('L3-L3')).toThrow('pairs a level with itself');
  });
});

const game = (white: string, black: string, result: string, termination = 'normal') =>
  `[Event "Fastchess Tournament"]\n[Site "?"]\n[White "${white}"]\n[Black "${black}"]\n[Result "${result}"]\n[Termination "${termination}"]\n\n1. e4 e5 ${result}\n\n`;

describe('countResults', () => {
  it('counts the player’s wins, draws and losses with either colour', () => {
    const pgn = [
      game('L4', 'SF1350', '1-0'),
      game('SF1350', 'L4', '1-0'),
      game('SF1350', 'L4', '0-1'),
      game('L4', 'SF1350', '0-1'),
      game('L4', 'SF1350', '1/2-1/2'),
      game('SF1350', 'L4', '1/2-1/2'),
    ].join('');
    expect(countResults(pgn, 'L4')).toEqual({ wins: 2, draws: 2, losses: 2, timeLosses: 0 });
    expect(countResults(pgn, 'SF1350')).toEqual({ wins: 2, draws: 2, losses: 2, timeLosses: 0 });
  });

  it('skips unfinished games, other players’ games and text before the first game', () => {
    const pgn =
      'garbage\n' +
      game('L4', 'SF1350', '*') +
      game('L5', 'SF1650', '1-0') +
      game('L4', 'SF1350', '1-0');
    expect(countResults(pgn, 'L4')).toEqual({ wins: 1, draws: 0, losses: 0, timeLosses: 0 });
    expect(countResults('', 'L4')).toEqual({ wins: 0, draws: 0, losses: 0, timeLosses: 0 });
  });

  it('matches the exact name ("L1" is not "L11" or "L1 Pip")', () => {
    const pgn = game('L1 Pip', 'L2', '1-0') + game('L11', 'L2', '1-0');
    expect(countResults(pgn, 'L1')).toEqual({ wins: 0, draws: 0, losses: 0, timeLosses: 0 });
  });
});

it('countResults: counts the player’s losses on time (and not the opponent’s)', () => {
  const pgn =
    game('L4', 'SF1350', '0-1', 'time forfeit') +
    game('SF1350', 'L4', '1-0', 'time forfeit') +
    game('SF1350', 'L4', '0-1', 'time forfeit') + // the anchor lost on time
    game('L4', 'SF1350', '0-1') +
    game('L4', 'SF1350', '1/2-1/2', 'adjudication');
  expect(countResults(pgn, 'L4')).toEqual({ wins: 1, draws: 1, losses: 3, timeLosses: 2 });
  expect(countResults(pgn, 'SF1350')).toEqual({ wins: 3, draws: 1, losses: 1, timeLosses: 1 });
});

describe('eloDifference', () => {
  it('an even score is 0 Elo', () => {
    expect(eloDifference({ wins: 100, draws: 300, losses: 100 })!.elo).toBeCloseTo(0, 6);
  });

  it('75% is about +191, 25% about −191', () => {
    expect(eloDifference({ wins: 375, draws: 0, losses: 125 })!.elo).toBeCloseTo(190.85, 1);
    expect(eloDifference({ wins: 125, draws: 0, losses: 375 })!.elo).toBeCloseTo(-190.85, 1);
  });

  it('more games give a narrower margin; draws narrow it too', () => {
    const small = eloDifference({ wins: 60, draws: 0, losses: 40 })!;
    const large = eloDifference({ wins: 300, draws: 0, losses: 200 })!;
    const drawish = eloDifference({ wins: 50, draws: 400, losses: 50 })!;
    expect(large.margin).toBeLessThan(small.margin);
    expect(drawish.margin).toBeLessThan(
      eloDifference({ wins: 250, draws: 0, losses: 250 })!.margin,
    );
    // 500 decisive games at 50%: about ±30 Elo.
    expect(eloDifference({ wins: 250, draws: 0, losses: 250 })!.margin).toBeCloseTo(30.5, 0);
  });

  it('no games, 0% or 100%: no finite estimate', () => {
    expect(eloDifference({ wins: 0, draws: 0, losses: 0 })).toBeUndefined();
    expect(eloDifference({ wins: 10, draws: 0, losses: 0 })).toBeUndefined();
    expect(eloDifference({ wins: 0, draws: 0, losses: 10 })).toBeUndefined();
  });

  it('a near-perfect score still has a finite margin', () => {
    const estimate = eloDifference({ wins: 499, draws: 0, losses: 1 })!;
    expect(Number.isFinite(estimate.elo)).toBe(true);
    expect(Number.isFinite(estimate.margin)).toBe(true);
  });
});

const result = (text: string, wins: number, draws: number, losses: number): PairingResult => ({
  pairing: parsePairing(text),
  results: { wins, draws, losses },
});

describe('rateLevels', () => {
  it('a level against an anchor: the anchor’s Elo plus the difference', () => {
    const [rating] = rateLevels([result('L4-A1350', 250, 0, 250)]);
    expect(rating).toMatchObject({ level: 4, via: 'L4-A1350' });
    expect(rating!.elo).toBeCloseTo(1350, 6);
  });

  it('follows a chain down from the anchor, and the margins add up', () => {
    const ratings = rateLevels([
      result('L1-L2', 125, 0, 375), // −191
      result('L2-L3', 125, 0, 375), // −191
      result('L3-A1320', 250, 0, 250), // 1320
    ]);
    expect(ratings.map(({ level }) => level)).toEqual([1, 2, 3]);
    expect(ratings[2]!.elo).toBeCloseTo(1320, 6);
    expect(ratings[1]!.elo).toBeCloseTo(1320 - 190.85, 1);
    expect(ratings[0]!.elo).toBeCloseTo(1320 - 2 * 190.85, 1);
    expect(ratings[0]!.via).toBe('L1-L2 → L2-L3 → L3-A1320');
    expect(ratings[1]!.margin).toBeGreaterThan(ratings[2]!.margin);
    expect(ratings[0]!.margin).toBeGreaterThan(ratings[1]!.margin);
  });

  it('the chain works in any order of pairings', () => {
    const forward = rateLevels([
      result('L3-A1320', 250, 0, 250),
      result('L2-L3', 125, 0, 375),
      result('L1-L2', 125, 0, 375),
    ]);
    const backward = rateLevels([
      result('L1-L2', 125, 0, 375),
      result('L2-L3', 125, 0, 375),
      result('L3-A1320', 250, 0, 250),
    ]);
    expect(forward).toEqual(backward);
  });

  it('several pairings for a level: the inverse-variance average, with a smaller margin', () => {
    const one = rateLevels([result('L5-A1650', 250, 0, 250)])[0]!;
    const [both] = rateLevels([result('L5-A1650', 250, 0, 250), result('L5-A1700', 250, 0, 250)]);
    expect(both!.elo).toBeCloseTo(1675, 6);
    expect(both!.margin).toBeLessThan(one.margin);
    expect(both!.via).toBe('L5-A1650 + L5-A1700');
  });

  it('a level with an anchor and a chain waits for the chain’s base and uses both', () => {
    const [level3] = rateLevels([
      result('L3-L4', 250, 0, 250),
      result('L3-A1320', 250, 0, 250),
      result('L4-A1400', 250, 0, 250),
    ]);
    expect(level3!.level).toBe(3);
    expect(level3!.elo).toBeGreaterThan(1320);
    expect(level3!.elo).toBeLessThan(1400);
    expect(level3!.via).toContain('L3-L4 → L4-A1400');
  });

  it('leaves out a level whose chain never reaches an anchor, or whose score was 0% or 100%', () => {
    expect(rateLevels([result('L1-L2', 10, 0, 10)])).toEqual([]);
    expect(rateLevels([result('L4-A1350', 0, 0, 500)])).toEqual([]);
    // L2's only link is 100%, so L1's chain stops there.
    expect(rateLevels([result('L1-L2', 10, 0, 10), result('L2-A1320', 50, 0, 0)])).toEqual([]);
  });

  it('a loop between levels without an anchor ends (rates nothing)', () => {
    expect(rateLevels([result('L1-L2', 10, 0, 10), result('L2-L1', 10, 0, 10)])).toEqual([]);
  });

  it('no pairings: nothing', () => {
    expect(rateLevels([])).toEqual([]);
  });
});

describe('report', () => {
  it('lists every pairing and each level’s Elo', () => {
    const text = report([
      result('L4-A1350', 250, 0, 250),
      result('L3-A1320', 0, 0, 500),
      result('L7-A2400', 375, 0, 125),
    ]);
    expect(text).toContain('| L4-A1350 | 500 | 250 / 0 / 250 | 0 | 50.0% | +0 ± ');
    expect(text).toContain('| L3-A1320 | 500 | 0 / 0 / 500 | 0 | 0.0% | no estimate |');
    expect(text).toContain('| L7-A2400 | 500 | 375 / 0 / 125 | 0 | 75.0% | +191 ± ');
    expect(text).toMatch(/\| 4 \| 1350 ± \d+ \| L4-A1350 \|/);
    expect(text).toMatch(/\| 7 \| 2591 ± \d+ \| L7-A2400 \|/);
    expect(text).not.toMatch(/\| 3 \| /);
  });

  it('a negative difference uses a minus sign; no games shows 0.0%', () => {
    const text = report([result('L4-A1350', 125, 0, 375), result('L5-A1650', 0, 0, 0)]);
    expect(text).toContain('| −191 ± ');
    expect(text).toContain('| L5-A1650 | 0 | 0 / 0 / 0 | 0 | 0.0% | no estimate |');
  });

  it('shows the losses on time', () => {
    const text = report([
      {
        pairing: parsePairing('L4-A1350'),
        results: { wins: 1, draws: 0, losses: 3, timeLosses: 2 },
      },
    ]);
    expect(text).toContain('| L4-A1350 | 4 | 1 / 0 / 3 | 2 | 25.0% |');
  });
});
