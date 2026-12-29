/**
 * Load-test profiles (GitHub issue #257, load-tests/lib/profiles.ts): how many virtual users a
 * scenario runs over time.
 */
import { describe, expect, it } from '@jest/globals';
import {
  buildPlan,
  durationSeconds,
  parseProfile,
  peakOf,
  planSeconds,
  PROFILES,
  readCount,
  readProfileOptions,
  type ProfileOptions,
} from '../../../load-tests/lib/profiles.js';

const OPTIONS: ProfileOptions = {
  target: 10,
  max: 40,
  step: 10,
  stepMinutes: 2,
  holdMinutes: 15,
  soakMinutes: 90,
};

describe('parseProfile', () => {
  it('is smoke when PROFILE is not set', () => {
    expect(parseProfile(undefined)).toBe('smoke');
  });

  it.each(PROFILES)('accepts %s, in any case and with spaces around', (profile) => {
    expect(parseProfile(profile)).toBe(profile);
    expect(parseProfile(` ${profile.toUpperCase()} `)).toBe(profile);
  });

  it.each(['', 'heavy', 'smoke1'])('refuses "%s", naming the profiles', (value) => {
    expect(() => parseProfile(value)).toThrow('smoke, load, stress, spike, soak');
  });
});

describe('readCount', () => {
  it('uses the fallback when the value is unset or blank', () => {
    expect(readCount(undefined, 7)).toBe(7);
    expect(readCount('  ', 7)).toBe(7);
  });

  it('reads a whole number', () => {
    expect(readCount('25', 7)).toBe(25);
  });

  it('allows 0 when the minimum is 0', () => {
    expect(readCount('0', 7, 0)).toBe(0);
  });

  it.each(['0', '-3', '2.5', 'ten', '1e'])('refuses "%s" (minimum 1)', (value) => {
    expect(() => readCount(value, 7)).toThrow('whole number of at least 1');
  });
});

describe('readProfileOptions', () => {
  it('takes the scenario default, and the others from it, when nothing is set', () => {
    expect(readProfileOptions({}, 10)).toEqual({ ...OPTIONS, step: 5 });
  });

  it('reads every option from the environment', () => {
    expect(
      readProfileOptions(
        {
          TARGET: '5',
          MAX: '100',
          STEP: '20',
          STEP_MINUTES: '3',
          HOLD_MINUTES: '10',
          SOAK_MINUTES: '120',
        },
        10,
      ),
    ).toEqual({ target: 5, max: 100, step: 20, stepMinutes: 3, holdMinutes: 10, soakMinutes: 120 });
  });

  it('derives max (4 × target) and step (half the target, at least 1) from TARGET', () => {
    expect(readProfileOptions({ TARGET: '3' }, 10)).toMatchObject({ max: 12, step: 2 });
    expect(readProfileOptions({ TARGET: '1' }, 10)).toMatchObject({ max: 4, step: 1 });
  });

  it('refuses a bad number', () => {
    expect(() => readProfileOptions({ TARGET: 'lots' }, 10)).toThrow('"lots"');
  });
});

describe('buildPlan', () => {
  it('smoke: one user from the start, for 30 seconds', () => {
    const plan = buildPlan('smoke', OPTIONS);
    expect(plan).toEqual({ start: 1, stages: [{ duration: '30s', target: 1 }] });
    expect(peakOf(plan)).toBe(1);
  });

  it('load: ramp to the target in 2 minutes, hold, ramp down', () => {
    expect(buildPlan('load', OPTIONS)).toEqual({
      start: 0,
      stages: [
        { duration: '2m', target: 10 },
        { duration: '15m', target: 10 },
        { duration: '1m', target: 0 },
      ],
    });
  });

  it('stress: a step of users every stepMinutes, up to max, then down', () => {
    const plan = buildPlan('stress', OPTIONS);
    expect(plan.stages).toEqual([
      { duration: '30s', target: 10 },
      { duration: '2m', target: 10 },
      { duration: '30s', target: 20 },
      { duration: '2m', target: 20 },
      { duration: '30s', target: 30 },
      { duration: '2m', target: 30 },
      { duration: '30s', target: 40 },
      { duration: '2m', target: 40 },
      { duration: '1m', target: 0 },
    ]);
    expect(peakOf(plan)).toBe(40);
  });

  it('stress: always ends at max, even when the steps do not reach it exactly', () => {
    const plan = buildPlan('stress', { ...OPTIONS, max: 25 });
    expect(plan.stages.map((stage) => stage.target)).toEqual([10, 10, 20, 20, 25, 25, 0]);
  });

  it('stress: a step larger than max goes straight to max', () => {
    const plan = buildPlan('stress', { ...OPTIONS, step: 50, max: 30 });
    expect(plan.stages.map((stage) => stage.target)).toEqual([30, 30, 0]);
  });

  it('the targets only rise during a stress run, until the end', () => {
    const targets = buildPlan('stress', { ...OPTIONS, step: 7, max: 50 }).stages.map(
      (stage) => stage.target,
    );
    const rising = targets.slice(0, -1);
    expect(rising).toEqual([...rising].sort((a, b) => a - b));
    expect(targets.at(-1)).toBe(0);
  });

  it('spike: the target in 10 seconds, held 2 minutes, back to 0 in 10 seconds', () => {
    expect(buildPlan('spike', OPTIONS).stages).toEqual([
      { duration: '10s', target: 10 },
      { duration: '2m', target: 10 },
      { duration: '10s', target: 0 },
    ]);
  });

  it('soak: ramp over 5 minutes, hold soakMinutes, ramp down', () => {
    const plan = buildPlan('soak', OPTIONS);
    expect(plan.stages[1]).toEqual({ duration: '90m', target: 10 });
    expect(planSeconds(plan)).toBe((5 + 90 + 2) * 60);
  });

  it.each(PROFILES)('%s ends with no users (or one, for smoke)', (profile) => {
    const plan = buildPlan(profile, OPTIONS);
    expect(plan.stages.at(-1)!.target).toBe(profile === 'smoke' ? 1 : 0);
  });
});

describe('durationSeconds and planSeconds', () => {
  it.each([
    ['30s', 30],
    ['2m', 120],
    ['1h', 3600],
  ])('%s is %d seconds', (duration, seconds) => {
    expect(durationSeconds(duration)).toBe(seconds);
  });

  it.each(['', '10', '1.5m', '2d'])('refuses "%s"', (duration) => {
    expect(() => durationSeconds(duration)).toThrow('Unknown duration');
  });

  it('adds up the stages of a load run', () => {
    expect(planSeconds(buildPlan('load', OPTIONS))).toBe(120 + 900 + 60);
  });
});
