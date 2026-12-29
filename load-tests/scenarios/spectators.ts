/**
 * Scenario C (GitHub issue #257): one public game and many people watching it. One virtual
 * user hosts the game (its two accounts play, a move every 2–4 s, game after game); the others
 * watch it. Measures move_round_trip and move_delivered of the players as the audience grows
 * (each move is broadcast to every spectator), and spectator_updates. Over
 * MAX_SPECTATORS_PER_GAME (50) the server closes with SPECTATORS_FULL, counted in `refused`.
 * Default target: 50 spectators.
 *
 *   k6 run --env PROFILE=smoke load-tests/scenarios/spectators.ts
 */
import { paceOf } from '../k6/config.ts';
import { hostPublicGame, iteration, spectate } from '../k6/flows.ts';
import {
  checkBeforeRun,
  limit,
  optionsOf,
  peakOf,
  planFor,
  planSeconds,
  report,
  soloScenario,
  usersScenario,
} from '../k6/run.ts';

const plan = planFor(50);
const pace = paceOf(
  { thinkMinMs: 2000, thinkMaxMs: 4000, plies: 200 },
  { thinkMinMs: 500, thinkMaxMs: 1000, plies: 40 },
);

export const options = optionsOf(
  {
    host: soloScenario('host', planSeconds(plan) + 30),
    spectators: { ...usersScenario('watch', plan), startTime: '10s' },
  },
  {
    move_round_trip: [limit('p(95)<150')],
    move_delivered: [limit('p(95)<200')],
  },
);

export function setup() {
  checkBeforeRun('C spectators', peakOf(plan) + 1);
}

export function host() {
  return iteration('host', () => hostPublicGame(pace));
}

export function watch() {
  return iteration('spectator', () => spectate());
}

export const handleSummary = report('C: one public game and its spectators');
