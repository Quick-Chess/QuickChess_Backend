/**
 * The load test's settings (GitHub issue #257), from k6's environment: `k6 run --env NAME=value`
 * or the shell's environment. See docs/performance.md for how to run a scenario.
 *
 *   BASE_URL            the API, where GET /health answers (default http://localhost:3000)
 *   WS_URL              its WebSocket address (default: BASE_URL with ws:// or wss://)
 *   ORIGIN              an origin in the server's CORS_ORIGINS (default http://localhost:5173)
 *   LOADTEST_PREFIX     the accounts' username prefix (default loadtest-)
 *   LOADTEST_COUNT      how many accounts exist (loadtest-001 … loadtest-<count>)
 *   LOADTEST_PASSWORD   their password (never printed)
 *   PROFILE             smoke, load, stress, spike or soak (default smoke)
 *   TARGET, MAX, STEP, STEP_MINUTES, HOLD_MINUTES, SOAK_MINUTES   see lib/profiles.ts
 *   THINK_MIN_MS, THINK_MAX_MS   a player's pause before each move
 *   PLIES               moves per game (both sides together; bot games: the player's moves)
 *   SEED                the random moves' seed, to repeat a run (default: the time)
 *   ABORT_ON_FAIL       false: a failed threshold doesn't stop the run (default true)
 *   SUMMARY_DIR         where the report is written (default load-tests/results)
 */
import { DEFAULT_PREFIX } from '../lib/accounts.ts';
import { parseProfile, readCount, type Profile } from '../lib/profiles.ts';

const env = __ENV as Record<string, string | undefined>;

export const BASE_URL = (env.BASE_URL ?? 'http://localhost:3000').replace(/\/+$/, '');
export const WS_URL = (env.WS_URL ?? BASE_URL.replace(/^http/, 'ws')).replace(/\/+$/, '');
export const ORIGIN = env.ORIGIN ?? 'http://localhost:5173';
export const PREFIX = env.LOADTEST_PREFIX ?? DEFAULT_PREFIX;
export const ACCOUNT_COUNT = readCount(env.LOADTEST_COUNT, 0, 0);
export const PASSWORD = env.LOADTEST_PASSWORD ?? '';
export const PROFILE: Profile = parseProfile(env.PROFILE);
export const ABORT_ON_FAIL = env.ABORT_ON_FAIL !== 'false';
export const SEED = readCount(env.SEED, Date.now() % 2 ** 31, 0);
export const SUMMARY_DIR = (env.SUMMARY_DIR ?? 'load-tests/results').replace(/\/+$/, '');

/** A smoke run plays short, quick games; the others play at a person's pace. */
const SMOKE = PROFILE === 'smoke';

export interface Pace {
  thinkMinMs: number;
  thinkMaxMs: number;
  plies: number;
}

/** The pace of a scenario: its defaults (normal and smoke), changed by THINK_*_MS and PLIES. */
export function paceOf(
  normal: Pace,
  smoke: Pace = { thinkMinMs: 200, thinkMaxMs: 600, plies: 10 },
) {
  const base = SMOKE ? smoke : normal;
  const thinkMinMs = readCount(env.THINK_MIN_MS, base.thinkMinMs, 0);
  return {
    thinkMinMs,
    thinkMaxMs: Math.max(thinkMinMs, readCount(env.THINK_MAX_MS, base.thinkMaxMs, 0)),
    plies: readCount(env.PLIES, base.plies),
  };
}

/** Waits, in milliseconds: how long the scripts wait for each answer. */
export const TIMEOUTS = {
  /** The connection opened and 'authenticated' arrived. */
  connect: 15_000,
  /** A move's new game_state. */
  move: 15_000,
  /** The bot's move (its think time, BOT_MAX_MOVETIME_MS, and a queue under load). */
  bot: 60_000,
  /** The connection closing after the result. */
  close: 15_000,
};

export { env };
