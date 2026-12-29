/**
 * Load-test profiles (GitHub issue #257): how many virtual users (or, for the sign-in burst,
 * requests per second) a scenario runs, and for how long. Pure: no k6 imports, so the unit tests
 * (tests/unit/load-tests/) can check it.
 *
 *   smoke   1 user, a short run: does the scenario work at all?
 *   load    ramp to `target`, hold for `holdMinutes`, ramp down
 *   stress  `step` more every `stepMinutes`, up to `max`: where does it break?
 *   spike   0 → `target` in 10 seconds, hold 2 minutes, back to 0
 *   soak    ramp to `target` over 5 minutes, hold for `soakMinutes`
 *
 * Every number can be changed with an environment variable (see readProfileOptions).
 */

export const PROFILES = ['smoke', 'load', 'stress', 'spike', 'soak'] as const;
export type Profile = (typeof PROFILES)[number];

export interface Stage {
  duration: string;
  target: number;
}

export interface ProfileOptions {
  /** The users (or requests per second) of a load, spike or soak run. */
  target: number;
  /** stress: the most users. */
  max: number;
  /** stress: users added at each step. */
  step: number;
  /** stress: how long each step is held. */
  stepMinutes: number;
  /** load: how long the target is held. */
  holdMinutes: number;
  /** soak: how long the target is held. */
  soakMinutes: number;
}

export interface Plan {
  /** Users running when the test starts. */
  start: number;
  stages: Stage[];
}

/** The profile named by `value` (PROFILE); smoke when it is not set. */
export function parseProfile(value: string | undefined): Profile {
  const name = (value ?? 'smoke').trim().toLowerCase();
  if ((PROFILES as readonly string[]).includes(name)) return name as Profile;
  throw new Error(`PROFILE must be one of: ${PROFILES.join(', ')} (got "${value}")`);
}

/** A whole number of at least `min` from an environment value, or `fallback` when unset. */
export function readCount(value: string | undefined, fallback: number, min = 1): number {
  if (value === undefined || value.trim() === '') return fallback;
  const number = Number(value);
  if (!Number.isInteger(number) || number < min) {
    throw new Error(`Expected a whole number of at least ${min}, got "${value}"`);
  }
  return number;
}

/**
 * The options from the environment (TARGET, MAX, STEP, STEP_MINUTES, HOLD_MINUTES,
 * SOAK_MINUTES), each with the scenario's default `target`.
 */
export function readProfileOptions(
  env: Record<string, string | undefined>,
  defaultTarget: number,
): ProfileOptions {
  const target = readCount(env.TARGET, defaultTarget);
  return {
    target,
    max: readCount(env.MAX, target * 4),
    step: readCount(env.STEP, Math.max(1, Math.round(target / 2))),
    stepMinutes: readCount(env.STEP_MINUTES, 2),
    holdMinutes: readCount(env.HOLD_MINUTES, 15),
    soakMinutes: readCount(env.SOAK_MINUTES, 90),
  };
}

/** The users over time for a profile. */
export function buildPlan(profile: Profile, options: ProfileOptions): Plan {
  switch (profile) {
    case 'smoke':
      return { start: 1, stages: [{ duration: '30s', target: 1 }] };
    case 'load':
      return {
        start: 0,
        stages: [
          { duration: '2m', target: options.target },
          { duration: `${options.holdMinutes}m`, target: options.target },
          { duration: '1m', target: 0 },
        ],
      };
    case 'stress': {
      const stages: Stage[] = [];
      for (let users = options.step; users <= options.max; users += options.step) {
        stages.push({ duration: '30s', target: users });
        stages.push({ duration: `${options.stepMinutes}m`, target: users });
      }
      if (stages.at(-1)?.target !== options.max) {
        stages.push({ duration: '30s', target: options.max });
        stages.push({ duration: `${options.stepMinutes}m`, target: options.max });
      }
      stages.push({ duration: '1m', target: 0 });
      return { start: 0, stages };
    }
    case 'spike':
      return {
        start: 0,
        stages: [
          { duration: '10s', target: options.target },
          { duration: '2m', target: options.target },
          { duration: '10s', target: 0 },
        ],
      };
    case 'soak':
      return {
        start: 0,
        stages: [
          { duration: '5m', target: options.target },
          { duration: `${options.soakMinutes}m`, target: options.target },
          { duration: '2m', target: 0 },
        ],
      };
  }
}

/** The most users a plan reaches. */
export function peakOf(plan: Plan): number {
  return Math.max(plan.start, ...plan.stages.map((stage) => stage.target));
}

/** A stage duration ("30s", "2m", "1h") in seconds. */
export function durationSeconds(duration: string): number {
  const match = /^(\d+)(s|m|h)$/.exec(duration);
  if (!match) throw new Error(`Unknown duration "${duration}"`);
  const unit = { s: 1, m: 60, h: 3600 }[match[2] as 's' | 'm' | 'h'];
  return Number(match[1]) * unit;
}

/** How long a plan runs, in seconds (without k6's graceful stop). */
export function planSeconds(plan: Plan): number {
  return plan.stages.reduce((total, stage) => total + durationSeconds(stage.duration), 0);
}
