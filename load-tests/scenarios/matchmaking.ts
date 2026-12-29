/**
 * Scenario D (GitHub issue #257): many players pressing Play. Each virtual user presses Play,
 * waits for an opponent (another virtual user), and the game ends at once (White resigns).
 * Measures pair_time (Play → the game started). The limit of 20 Play presses a minute per
 * player and a full server answer 429 and 503, counted in `refused`. Default target: 20.
 *
 *   k6 run --env PROFILE=smoke --env TARGET=2 load-tests/scenarios/matchmaking.ts
 *
 * The smoke profile has one user, who never finds an opponent: use TARGET=2 with smoke, or the
 * run's `refused{reason:no_opponent}` is all you get.
 */
import { iteration, matchmake } from '../k6/flows.ts';
import { pause } from '../k6/socket.ts';
import {
  checkBeforeRun,
  limit,
  optionsOf,
  peakOf,
  planFor,
  report,
  usersScenario,
} from '../k6/run.ts';
import { env, PROFILE } from '../k6/config.ts';
import { readCount } from '../lib/profiles.ts';

// Smoke: TARGET users (2 to pair) for 30 s.
const smokeUsers = readCount(env.TARGET, 2);
const plan =
  PROFILE === 'smoke'
    ? { start: smokeUsers, stages: [{ duration: '30s', target: smokeUsers }] }
    : planFor(20);

export const options = optionsOf(
  { matchmaking: usersScenario('play', plan) },
  { pair_time: [limit('p(95)<2000')] },
);

export function setup() {
  checkBeforeRun('D matchmaking', peakOf(plan));
}

export async function play() {
  await iteration('matchmaking', () => matchmake());
  await pause(3000); // at most 20 Play presses a minute per player
}

export const handleSummary = report('D: matchmaking');
