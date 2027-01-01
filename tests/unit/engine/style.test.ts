/** Playing styles (GitHub issue #141): which of the engine's lines a character plays. */
import { describe, expect, it } from '@jest/globals';
import type { BotStyle } from '../../../src/engine/characters.js';
import {
  chooseBotMove,
  chooseStyledMove,
  deliberateMistake,
  hashSeed,
  isStyled,
  seededRandom,
  styleWeight,
  type StyleChoice,
} from '../../../src/engine/style.js';
import type { EngineLine } from '../../../src/engine/types.js';
import type { MoveFeatures } from '../../../src/game/chess-rules.js';

const line = (rank: number, uciMove: string, score: Partial<EngineLine>): EngineLine => ({
  rank,
  uciMove,
  pv: [uciMove],
  depth: 10,
  ...score,
});

const quiet = (uci: string): MoveFeatures => ({
  uci,
  check: false,
  captured: 0,
  mover: 3,
  castle: false,
  pawnTowardKing: false,
});

/** The anchor a2a3 (+20), a check (+10), a capture (−5), a quiet move (+60, too far) and a mate. */
const LINES = [
  line(1, 'h2h4', { mateIn: 3 }),
  line(2, 'a2a3', { evalCp: 20 }),
  line(3, 'b1c3', { evalCp: 10 }),
  line(4, 'd1d7', { evalCp: -5 }),
  line(5, 'g1f3', { evalCp: 80 }),
];
const FEATURES: Record<string, MoveFeatures> = {
  a2a3: quiet('a2a3'),
  b1c3: { ...quiet('b1c3'), check: true },
  d1d7: { ...quiet('d1d7'), captured: 3, mover: 9 },
  g1f3: quiet('g1f3'),
  h2h4: quiet('h2h4'),
};
const describeAll = (candidates: readonly string[]) => candidates.map((uci) => FEATURES[uci]!);

const choice = (overrides: Partial<StyleChoice> = {}): StyleChoice => ({
  anchor: 'a2a3',
  lines: LINES,
  style: 'aggressive',
  toleranceCp: 30,
  describe: describeAll,
  seed: 1,
  ...overrides,
});

const seeds = Array.from({ length: 300 }, (_, i) => hashSeed(`game:${i}`));

describe('chooseStyledMove', () => {
  it('balanced or no tolerance: always the engine’s choice', () => {
    for (const seed of seeds.slice(0, 50)) {
      expect(chooseStyledMove(choice({ style: 'balanced', seed }))).toBe('a2a3');
      expect(chooseStyledMove(choice({ toleranceCp: 0, seed }))).toBe('a2a3');
    }
  });

  it('never a move outside the tolerance of the engine’s choice, and never a mate line', () => {
    const played = new Set(seeds.map((seed) => chooseStyledMove(choice({ seed }))));
    expect([...played].sort()).toEqual(['a2a3', 'b1c3', 'd1d7']); // not g1f3 (+60 away), not h2h4 (mate)
  });

  it('the same seed and position give the same move; different seeds vary', () => {
    for (const seed of seeds.slice(0, 50)) {
      expect(chooseStyledMove(choice({ seed }))).toBe(chooseStyledMove(choice({ seed })));
    }
    expect(new Set(seeds.map((seed) => chooseStyledMove(choice({ seed })))).size).toBeGreaterThan(
      1,
    );
  });

  it('a mating or mated anchor is played as it is', () => {
    const mating = [line(1, 'h2h4', { mateIn: 2 }), line(2, 'a2a3', { evalCp: 900 })];
    const mated = [line(1, 'h2h4', { mateIn: -2 }), line(2, 'a2a3', { evalCp: -900 })];
    for (const seed of seeds.slice(0, 50)) {
      expect(chooseStyledMove(choice({ anchor: 'h2h4', lines: mating, seed }))).toBe('h2h4');
      expect(chooseStyledMove(choice({ anchor: 'h2h4', lines: mated, seed }))).toBe('h2h4');
    }
  });

  it('the engine’s choice when it isn’t among the lines, has no score, or can’t be described', () => {
    expect(chooseStyledMove(choice({ anchor: 'e2e4' }))).toBe('e2e4');
    const noScore = [line(1, 'a2a3', {}), line(2, 'b1c3', { evalCp: 0 })];
    expect(chooseStyledMove(choice({ lines: noScore }))).toBe('a2a3');
    for (const seed of seeds.slice(0, 50)) {
      expect(chooseStyledMove(choice({ describe: () => null, seed }))).toBe('a2a3');
    }
  });

  it('the style tilts the choice: aggressive plays the check more often than positional', () => {
    const count = (style: BotStyle, move: string) =>
      seeds.filter((seed) => chooseStyledMove(choice({ style, seed })) === move).length;
    expect(count('aggressive', 'b1c3')).toBeGreaterThan(count('positional', 'b1c3'));
    expect(count('positional', 'a2a3')).toBeGreaterThan(count('aggressive', 'a2a3'));
  });
});

describe('styleWeight', () => {
  const check = { ...quiet('x'), check: true };
  const capture = { ...quiet('x'), captured: 3, mover: 3 };
  const storm = { ...quiet('x'), mover: 1, pawnTowardKing: true };
  const castle = { ...quiet('x'), mover: 0, castle: true };

  it.each<[BotStyle, MoveFeatures, MoveFeatures]>([
    ['aggressive', check, quiet('x')],
    ['aggressive', storm, quiet('x')],
    ['solid', capture, quiet('x')], // an even trade
    ['solid', castle, quiet('x')],
    ['solid', quiet('x'), storm],
    ['tactical', check, capture],
    ['tactical', capture, quiet('x')],
    ['positional', quiet('x'), check],
  ])('%s prefers the first move to the second', (style, liked, other) => {
    expect(styleWeight(style, liked)).toBeGreaterThan(styleWeight(style, other));
  });

  it('balanced weighs every move the same; no weight is ever below 0.25', () => {
    expect(styleWeight('balanced', check)).toBe(styleWeight('balanced', quiet('x')));
    for (const style of ['aggressive', 'solid', 'tactical', 'positional', 'balanced'] as const) {
      for (const move of [check, capture, storm, castle, quiet('x')]) {
        expect(styleWeight(style, move)).toBeGreaterThanOrEqual(0.25);
      }
    }
  });
});

describe('seeds', () => {
  it('hashSeed is stable and spreads nearby inputs', () => {
    expect(hashSeed('abc:4:0')).toBe(hashSeed('abc:4:0'));
    expect(hashSeed('abc:4:0')).not.toBe(hashSeed('abc:5:0'));
  });

  it('seededRandom stays in [0, 1)', () => {
    for (const seed of [0, 1, 2 ** 32 - 1, ...seeds]) {
      const value = seededRandom(seed);
      expect(value).toBeGreaterThanOrEqual(0);
      expect(value).toBeLessThan(1);
    }
  });
});

describe('deliberateMistake (#148): levels 1–3 sometimes play a random legal move', () => {
  const LEGAL = ['a2a3', 'b2b3', 'c2c3', 'd2d3', 'e2e3', 'f2f3', 'g2g3', 'h2h3'];
  const legal = () => LEGAL;

  it.each([undefined, 0, -0.5, Number.NaN])('never with chance %p', (chance) => {
    for (let seed = 0; seed < 200; seed += 1) {
      expect(deliberateMistake(chance, legal, seed)).toBeUndefined();
    }
  });

  it('always with chance 1, and only legal moves', () => {
    for (let seed = 0; seed < 200; seed += 1) {
      expect(LEGAL).toContain(deliberateMistake(1, legal, seed));
    }
  });

  it('about as often as the chance says, over many positions', () => {
    for (const chance of [0.04, 0.12, 0.25]) {
      let mistakes = 0;
      for (let seed = 0; seed < 5_000; seed += 1) {
        if (deliberateMistake(chance, legal, hashSeed(`game:${seed}`)) !== undefined) mistakes += 1;
      }
      expect(mistakes / 5_000).toBeGreaterThan(chance * 0.8);
      expect(mistakes / 5_000).toBeLessThan(chance * 1.2);
    }
  });

  it('spreads its picks over the legal moves', () => {
    const picked = new Set<string>();
    for (let seed = 0; seed < 500; seed += 1) picked.add(deliberateMistake(1, legal, seed)!);
    expect(picked.size).toBe(LEGAL.length);
  });

  it('the same seed gives the same answer; the legal moves are asked for only when it happens', () => {
    let asked = 0;
    const counting = () => {
      asked += 1;
      return LEGAL;
    };
    const results = Array.from({ length: 100 }, (_, seed) =>
      deliberateMistake(0.25, counting, seed),
    );
    expect(asked).toBe(results.filter((move) => move !== undefined).length);
    expect(Array.from({ length: 100 }, (_, seed) => deliberateMistake(0.25, legal, seed))).toEqual(
      results,
    );
  });

  it('no legal move (never expected): no mistake', () => {
    expect(deliberateMistake(1, () => [], 7)).toBeUndefined();
  });
});

describe('chooseBotMove: a mistake, else the style, else the engine', () => {
  const LINES = [line(1, 'e2e4', { evalCp: 30 }), line(2, 'd2d4', { evalCp: 28 })];
  const base = {
    anchor: 'e2e4',
    lines: LINES,
    describe: (candidates: readonly string[]) => candidates.map(quiet),
    legalMoves: () => ['h2h3'],
  };

  it('a mistake wins over the style and the engine', () => {
    expect(
      chooseBotMove({
        ...base,
        styled: { style: 'positional', toleranceCp: 30 },
        mistakeChance: 1,
        seed: 1,
      }),
    ).toBe('h2h3');
  });

  it('no mistake and no style: the engine’s move', () => {
    for (let seed = 0; seed < 50; seed += 1) {
      expect(chooseBotMove({ ...base, styled: undefined, mistakeChance: undefined, seed })).toBe(
        'e2e4',
      );
    }
  });

  it('no mistake: exactly chooseStyledMove’s pick', () => {
    for (let seed = 0; seed < 50; seed += 1) {
      const styled = { style: 'positional' as const, toleranceCp: 30 };
      expect(chooseBotMove({ ...base, styled, mistakeChance: 0, seed })).toBe(
        chooseStyledMove({ ...base, ...styled, seed }),
      );
    }
  });
});

describe('isStyled', () => {
  it.each([
    ['aggressive', 60, true],
    ['positional', 30, true],
    ['aggressive', 0, false],
    ['balanced', 50, false],
    ['balanced', 0, false],
  ] as const)('%s with %p cp → %p', (style, toleranceCp, expected) => {
    expect(isStyled({ style, toleranceCp })).toBe(expected);
  });
});
