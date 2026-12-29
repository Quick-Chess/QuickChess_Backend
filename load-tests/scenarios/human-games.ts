/**
 * Scenario A (GitHub issue #257): games between two people. Each virtual user is one private
 * game, its two accounts playing both sides with a pause of 2–10 s before each move.
 * Measures move_round_trip (a move → the mover's new state) and move_delivered (→ the
 * opponent's). Default target: 10 games at once.
 *
 *   k6 run --env PROFILE=smoke load-tests/scenarios/human-games.ts
 */
import { paceOf } from '../k6/config.ts';
import { humanGame, iteration } from '../k6/flows.ts';
import {
  checkBeforeRun,
  limit,
  optionsOf,
  peakOf,
  planFor,
  report,
  usersScenario,
} from '../k6/run.ts';

const plan = planFor(10);
const pace = paceOf({ thinkMinMs: 2000, thinkMaxMs: 10_000, plies: 60 });

export const options = optionsOf(
  { human_games: usersScenario('play', plan) },
  {
    move_round_trip: [limit('p(95)<150')],
    move_delivered: [limit('p(95)<200')],
  },
);

export function setup() {
  checkBeforeRun('A human games', peakOf(plan));
}

export function play() {
  return iteration('human-games', () => humanGame(pace));
}

export const handleSummary = report('A: games between people');
