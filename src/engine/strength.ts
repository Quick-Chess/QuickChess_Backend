/**
 * How strong the bot plays (GitHub issue #93): 8 levels and a custom strength, turned into the
 * engine's search limits for one move.
 *
 * The levels are measured (#148): fastchess games against Stockfish's own `UCI_Elo` at 60+0.6,
 * results in docs/bot-strength.md. They are about 300 Elo apart, 600 to 2400. `UCI_Elo` starts
 * at 1320, so levels 1–3 play at 1320 and add deliberate mistakes: each move is, by chance, a
 * random legal move instead (mistakeChance).
 *
 * Pure: no engine, no clock reads. Callers pass the engine's Elo range (from its handshake) and
 * the bot's clock.
 */
import { EngineRequestError, type EngineStrength } from './types.js';

export interface BotLevel {
  /** 1 (weakest) to 8 (full strength). */
  level: number;
  name: string;
  /** The approximate Elo shown to players (≈); null for full strength (no meaningful number). */
  approxElo: number | null;
  /** One line for the level picker. */
  description: string;
  /** Undefined = full strength. */
  strength: EngineStrength | undefined;
  /** Stop at this depth even if time is left. */
  depth?: number;
  /**
   * The chance (0–1) that a move is a random legal move instead of the engine's (style.ts
   * chooseBotMove): the deliberate mistakes of the levels below Stockfish's Elo range.
   */
  mistakeChance?: number;
  /** Think time per move, in ms; null = the server's maximum (BOT_MAX_MOVETIME_MS). */
  movetimeMs: number | null;
}

export const BOT_LEVELS: readonly BotLevel[] = Object.freeze([
  {
    level: 1,
    name: 'Beginner',
    approxElo: 600,
    description: 'Just learning: misses threats and gives pieces away.',
    strength: { elo: 1320 },
    mistakeChance: 0.35,
    movetimeMs: 150,
  },
  {
    level: 2,
    name: 'Novice',
    approxElo: 900,
    description: 'Knows the moves, still blunders often.',
    strength: { elo: 1320 },
    mistakeChance: 0.15,
    movetimeMs: 150,
  },
  {
    level: 3,
    name: 'Casual',
    approxElo: 1200,
    description: 'A relaxed club-night opponent.',
    strength: { elo: 1320 },
    mistakeChance: 0.025,
    movetimeMs: 150,
  },
  {
    level: 4,
    name: 'Intermediate',
    approxElo: 1500,
    description: 'Solid basics, punishes loose pieces.',
    strength: { elo: 1500 },
    movetimeMs: 300,
  },
  {
    level: 5,
    name: 'Club',
    approxElo: 1800,
    description: 'A strong club player.',
    // Vera's aggressive style costs about 40 Elo (measured at 1650: 1607 ± 30, #148).
    strength: { elo: 1840 },
    movetimeMs: 400,
  },
  {
    level: 6,
    name: 'Advanced',
    approxElo: 2100,
    description: 'Tournament strength: few mistakes.',
    strength: { elo: 2100 },
    movetimeMs: 600,
  },
  {
    level: 7,
    name: 'Expert',
    approxElo: 2400,
    description: 'Master level: very hard to beat.',
    strength: { elo: 2400 },
    movetimeMs: 800,
  },
  {
    level: 8,
    name: 'Maximum',
    approxElo: null,
    description: 'The full engine, at the server’s longest think time.',
    strength: undefined,
    movetimeMs: null,
  },
] satisfies BotLevel[]);

/** Custom strength: the think time players may choose, in ms (the maximum is BOT_MAX_MOVETIME_MS). */
export const CUSTOM_THINK_MS = Object.freeze({ min: 200, default: 1_000 });

/** What a player asks for: a level, or a custom Elo with an optional think time. */
export type BotStrengthRequest = { level: number } | { elo: number; thinkMs?: number };

/** A checked strength, as stored with the game (#60). */
export interface BotStrength {
  /** The level, or null for a custom Elo. */
  level: number | null;
  /** The Elo shown to players: the level's ≈Elo, or the custom one; null for full strength. */
  elo: number | null;
  /** The think time the player chose (or the level's), before the clock budget. */
  thinkMs: number;
  strength: EngineStrength | undefined;
  depth?: number;
  /** The level's mistakeChance (levels 1–3); absent = never a deliberate mistake. */
  mistakeChance?: number;
}

export interface StrengthLimits {
  /** The engine's `UCI_Elo` range (EngineInfo.elo); undefined until the engine has started. */
  eloRange: { min: number; max: number } | undefined;
  /** BOT_MAX_MOVETIME_MS. */
  maxMovetimeMs: number;
}

/**
 * Check a player's request and turn it into a strength. Throws EngineRequestError (with the field
 * and the allowed range in the message) for a level outside 1–8, an Elo outside the engine's
 * range, or a think time outside CUSTOM_THINK_MS.min–maxMovetimeMs.
 */
export function resolveBotStrength(
  request: BotStrengthRequest,
  limits: StrengthLimits,
): BotStrength {
  if ('level' in request) {
    const level = BOT_LEVELS.find((candidate) => candidate.level === request.level);
    if (!level) {
      throw new EngineRequestError(`level must be a whole number from 1 to ${BOT_LEVELS.length}`);
    }
    return {
      level: level.level,
      elo: level.approxElo,
      thinkMs: Math.min(level.movetimeMs ?? limits.maxMovetimeMs, limits.maxMovetimeMs),
      strength: level.strength,
      ...(level.depth !== undefined && { depth: level.depth }),
      ...(level.mistakeChance !== undefined && { mistakeChance: level.mistakeChance }),
    };
  }

  const range = limits.eloRange;
  if (!range) throw new EngineRequestError('A custom Elo needs the engine to be running');
  if (!Number.isInteger(request.elo) || request.elo < range.min || request.elo > range.max) {
    throw new EngineRequestError(`elo must be a whole number from ${range.min} to ${range.max}`);
  }
  const thinkMs = request.thinkMs ?? Math.min(CUSTOM_THINK_MS.default, limits.maxMovetimeMs);
  if (
    !Number.isInteger(thinkMs) ||
    thinkMs < CUSTOM_THINK_MS.min ||
    thinkMs > limits.maxMovetimeMs
  ) {
    throw new EngineRequestError(
      `thinkMs must be a whole number from ${CUSTOM_THINK_MS.min} to ${limits.maxMovetimeMs}`,
    );
  }
  return { level: null, elo: request.elo, thinkMs, strength: { elo: request.elo } };
}

/** The shortest the engine is ever given, however little time is left. */
export const MIN_THINK_MS = 50;
/** The share of the remaining time one move may use (#61). */
const MOVES_TO_PLAN_FOR = 30;
const INCREMENT_SHARE = 0.8;

export interface BotClock {
  /** The bot's time left, in ms. */
  remainingMs: number;
  /** The time control's increment, in ms (0 for 10+0). */
  incrementMs: number;
}

/**
 * The think time for one move (#61): the chosen think time, but never more than
 * time left / 30 + 0.8 × increment, never below 50 ms and never above BOT_MAX_MOVETIME_MS.
 */
export function thinkBudgetMs(thinkMs: number, clock: BotClock, maxMovetimeMs: number): number {
  const fromClock =
    Math.max(0, clock.remainingMs) / MOVES_TO_PLAN_FOR + INCREMENT_SHARE * clock.incrementMs;
  const budget = Math.floor(Math.min(thinkMs, fromClock, maxMovetimeMs));
  return Math.max(MIN_THINK_MS, budget);
}

/** The search limits for the bot's next move: its strength, within its clock budget. */
export function searchLimitsFor(
  strength: BotStrength,
  clock: BotClock,
  maxMovetimeMs: number,
): { movetimeMs: number; depth?: number; strength?: EngineStrength } {
  return {
    movetimeMs: thinkBudgetMs(strength.thinkMs, clock, maxMovetimeMs),
    ...(strength.depth !== undefined && { depth: strength.depth }),
    ...(strength.strength && { strength: strength.strength }),
  };
}

/** A reply never shows sooner than this after the player's move: instant replies feel broken. */
export const MIN_REPLY_MS = 400;

/**
 * How long to wait before playing the bot's move, given how long ago the player moved. The wait
 * is counted on the bot's clock (it is part of its turn).
 */
export function humanPaceDelayMs(sincePlayerMoveMs: number): number {
  return Math.max(0, MIN_REPLY_MS - Math.max(0, sincePlayerMoveMs));
}
