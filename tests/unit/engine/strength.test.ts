/** Bot strength: levels, custom Elo, the clock budget and the human pace (GitHub issue #93). */
import { describe, expect, it } from '@jest/globals';
import { EnginePool } from '../../../src/engine/engine-pool.js';
import {
  BOT_LEVELS,
  CUSTOM_THINK_MS,
  humanPaceDelayMs,
  MIN_REPLY_MS,
  MIN_THINK_MS,
  resolveBotStrength,
  searchLimitsFor,
  thinkBudgetMs,
  type StrengthLimits,
} from '../../../src/engine/strength.js';
import { EngineRequestError } from '../../../src/engine/types.js';
import { fakeSpawner, STARTING_FEN } from '../../support/fake-engine-process.js';

const LIMITS: StrengthLimits = { eloRange: { min: 1320, max: 3190 }, maxMovetimeMs: 1_500 };
/** 10+0 at the start: 600 s / 30 = 20 s, far above every think time. */
const FRESH_CLOCK = { remainingMs: 600_000, incrementMs: 0 };

describe('BOT_LEVELS', () => {
  it('8 levels, numbered 1–8, getting stronger', () => {
    expect(BOT_LEVELS.map((level) => level.level)).toEqual([1, 2, 3, 4, 5, 6, 7, 8]);
    const elos = BOT_LEVELS.map((level) => level.approxElo).filter((elo) => elo !== null);
    expect(elos).toEqual([...elos].sort((a, b) => a - b));
    expect(new Set(BOT_LEVELS.map((level) => level.name)).size).toBe(8);
    expect(Object.isFrozen(BOT_LEVELS)).toBe(true);
  });

  it('levels 1–3 sit below Stockfish’s Elo range: its lowest Elo plus deliberate mistakes (#148)', () => {
    const low = BOT_LEVELS.slice(0, 3);
    for (const level of low) {
      expect(level.strength).toEqual({ elo: 1320 });
      expect(level.depth).toBeUndefined();
      expect(level.mistakeChance).toBeGreaterThan(0);
      expect(level.mistakeChance).toBeLessThan(1);
    }
    // Fewer mistakes at each level up.
    const chances = low.map((level) => level.mistakeChance!);
    expect(chances).toEqual([...chances].sort((a, b) => b - a));
    expect(new Set(chances).size).toBe(3);
  });

  it('levels 4–8 never make deliberate mistakes', () => {
    for (const level of BOT_LEVELS.slice(3)) expect(level.mistakeChance).toBeUndefined();
  });

  it('the measured ladder (#148): about 300 Elo apart, 600 to 2400', () => {
    expect(BOT_LEVELS.map((level) => level.approxElo)).toEqual([
      600,
      900,
      1200,
      1500,
      1800,
      2100,
      2400,
      null,
    ]);
  });
});

describe('resolveBotStrength', () => {
  it.each([
    [1, { level: 1, elo: 600, thinkMs: 150, strength: { elo: 1320 }, mistakeChance: 0.35 }],
    [2, { level: 2, elo: 900, thinkMs: 150, strength: { elo: 1320 }, mistakeChance: 0.15 }],
    [3, { level: 3, elo: 1200, thinkMs: 150, strength: { elo: 1320 }, mistakeChance: 0.025 }],
    [4, { level: 4, elo: 1500, thinkMs: 300, strength: { elo: 1500 } }],
    [5, { level: 5, elo: 1800, thinkMs: 400, strength: { elo: 1840 } }],
    [6, { level: 6, elo: 2100, thinkMs: 600, strength: { elo: 2100 } }],
    [7, { level: 7, elo: 2400, thinkMs: 800, strength: { elo: 2400 } }],
    [8, { level: 8, elo: null, thinkMs: 1_500, strength: undefined }],
  ])('level %i', (level, expected) => {
    expect(resolveBotStrength({ level }, LIMITS)).toEqual(expected);
  });

  it('a level’s think time never exceeds the server maximum', () => {
    expect(resolveBotStrength({ level: 7 }, { ...LIMITS, maxMovetimeMs: 500 }).thinkMs).toBe(500);
    expect(resolveBotStrength({ level: 8 }, { ...LIMITS, maxMovetimeMs: 500 }).thinkMs).toBe(500);
  });

  it.each([0, 9, -1, 2.5, Number.NaN])('level %p → refused', (level) => {
    expect(() => resolveBotStrength({ level }, LIMITS)).toThrow(EngineRequestError);
    expect(() => resolveBotStrength({ level }, LIMITS)).toThrow(
      'level must be a whole number from 1 to 8',
    );
  });

  it('a custom Elo within the engine’s range, with the default or a chosen think time', () => {
    expect(resolveBotStrength({ elo: 1500 }, LIMITS)).toEqual({
      level: null,
      elo: 1500,
      thinkMs: CUSTOM_THINK_MS.default,
      strength: { elo: 1500 },
    });
    expect(resolveBotStrength({ elo: 1320, thinkMs: 200 }, LIMITS).thinkMs).toBe(200);
    expect(resolveBotStrength({ elo: 3190, thinkMs: 1_500 }, LIMITS).elo).toBe(3190);
    // A server maximum below the default: the default shrinks to it.
    expect(resolveBotStrength({ elo: 1500 }, { ...LIMITS, maxMovetimeMs: 600 }).thinkMs).toBe(600);
  });

  it.each([1319, 3191, 1500.5])('custom Elo %p → refused, naming the range', (elo) => {
    expect(() => resolveBotStrength({ elo }, LIMITS)).toThrow(
      'elo must be a whole number from 1320 to 3190',
    );
  });

  it.each([199, 1_501, 300.5])('custom think time %p → refused, naming the range', (thinkMs) => {
    expect(() => resolveBotStrength({ elo: 1500, thinkMs }, LIMITS)).toThrow(
      'thinkMs must be a whole number from 200 to 1500',
    );
  });

  it('a custom Elo before the engine reported its range → refused', () => {
    expect(() => resolveBotStrength({ elo: 1500 }, { ...LIMITS, eloRange: undefined })).toThrow(
      EngineRequestError,
    );
  });
});

describe('thinkBudgetMs (the clock budget, #61)', () => {
  it('plenty of time: the chosen think time', () => {
    expect(thinkBudgetMs(800, FRESH_CLOCK, 1_500)).toBe(800);
  });

  it('little time: time left / 30 (+ 0.8 × increment)', () => {
    expect(thinkBudgetMs(800, { remainingMs: 9_000, incrementMs: 0 }, 1_500)).toBe(300);
    expect(thinkBudgetMs(800, { remainingMs: 9_000, incrementMs: 250 }, 1_500)).toBe(500);
  });

  it('never below 50 ms, even with no time left; never above the server maximum', () => {
    expect(thinkBudgetMs(800, { remainingMs: 600, incrementMs: 0 }, 1_500)).toBe(MIN_THINK_MS);
    expect(thinkBudgetMs(800, { remainingMs: -5, incrementMs: 0 }, 1_500)).toBe(MIN_THINK_MS);
    expect(thinkBudgetMs(5_000, FRESH_CLOCK, 1_500)).toBe(1_500);
  });

  it('a 10+0 game of 150 bot moves, each using its whole budget, never runs out of time', () => {
    let remainingMs = 600_000;
    for (let move = 0; move < 150; move += 1) {
      remainingMs -= thinkBudgetMs(1_500, { remainingMs, incrementMs: 0 }, 1_500) + MIN_REPLY_MS;
    }
    // Each move costs at most budget + the human pace; ~150 × 1.9 s worst case.
    expect(remainingMs).toBeGreaterThan(0);
  });
});

describe('searchLimitsFor', () => {
  it('a level: its strength and think time within the budget (the mistakes stay out of the search)', () => {
    expect(searchLimitsFor(resolveBotStrength({ level: 2 }, LIMITS), FRESH_CLOCK, 1_500)).toEqual({
      movetimeMs: 150,
      strength: { elo: 1320 },
    });
    expect(searchLimitsFor(resolveBotStrength({ level: 6 }, LIMITS), FRESH_CLOCK, 1_500)).toEqual({
      movetimeMs: 600,
      strength: { elo: 2100 },
    });
  });

  it('a depth limit, when a strength has one, goes to the search', () => {
    const strength = { ...resolveBotStrength({ level: 2 }, LIMITS), depth: 3 };
    expect(searchLimitsFor(strength, FRESH_CLOCK, 1_500)).toEqual({
      movetimeMs: 150,
      depth: 3,
      strength: { elo: 1320 },
    });
  });

  it('full strength: no strength option at all (the engine at its best)', () => {
    expect(searchLimitsFor(resolveBotStrength({ level: 8 }, LIMITS), FRESH_CLOCK, 1_500)).toEqual({
      movetimeMs: 1_500,
    });
  });

  it('short on time: the budget wins over the level', () => {
    const low = { remainingMs: 3_000, incrementMs: 0 };
    expect(searchLimitsFor(resolveBotStrength({ level: 7 }, LIMITS), low, 1_500).movetimeMs).toBe(
      100,
    );
  });
});

describe('humanPaceDelayMs', () => {
  it('pads fast replies up to 400 ms after the player’s move, never slower ones', () => {
    expect(humanPaceDelayMs(0)).toBe(MIN_REPLY_MS);
    expect(humanPaceDelayMs(150)).toBe(250);
    expect(humanPaceDelayMs(400)).toBe(0);
    expect(humanPaceDelayMs(2_000)).toBe(0);
    expect(humanPaceDelayMs(-10)).toBe(MIN_REPLY_MS);
  });
});

describe('each level reaches the engine as the right UCI commands', () => {
  it.each(BOT_LEVELS.map((level) => level.level))('level %i', async (level) => {
    const { spawn, processes } = fakeSpawner();
    const pool = new EnginePool({
      size: 1,
      queueTimeoutMs: 3_000,
      maxMovetimeMs: 1_500,
      hashMb: 16,
      spawn,
    });
    const strength = resolveBotStrength({ level }, LIMITS);
    await pool.bestMove({ fen: STARTING_FEN, ...searchLimitsFor(strength, FRESH_CLOCK, 1_500) });
    const sent = processes[0]!.commands.filter(
      (command) => command.startsWith('setoption') || command.startsWith('go'),
    );
    const options = sent.filter((command) => /Skill Level|UCI_LimitStrength|UCI_Elo/.test(command));

    if (strength.strength && 'skillLevel' in strength.strength) {
      expect(options).toEqual([
        'setoption name UCI_LimitStrength value false',
        `setoption name Skill Level value ${strength.strength.skillLevel}`,
      ]);
      expect(processes[0]!.lastGo).toBe(`go movetime ${strength.thinkMs} depth ${strength.depth}`);
    } else if (strength.strength) {
      expect(options).toEqual([
        'setoption name Skill Level value 20',
        'setoption name UCI_LimitStrength value true',
        `setoption name UCI_Elo value ${strength.strength.elo}`,
      ]);
      expect(processes[0]!.lastGo).toBe(`go movetime ${strength.thinkMs}`);
    } else {
      expect(options).toEqual([
        'setoption name UCI_LimitStrength value false',
        'setoption name Skill Level value 20',
      ]);
      expect(processes[0]!.lastGo).toBe('go movetime 1500');
    }
    await pool.stop();
  });
});
