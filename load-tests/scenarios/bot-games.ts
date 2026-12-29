/**
 * Scenario B (GitHub issue #257): games against the computer, levels mixed (LEVELS, default
 * 1–8). Each virtual user is one private bot game, a move every 1–4 s. Measures bot_answer
 * (our move confirmed → the bot's move, tag `level`: think time + queue) and move_round_trip.
 * A full server (MAX_BOT_GAMES) refuses with 503, counted in `refused`. Default target: 3 games,
 * the production MAX_BOT_GAMES.
 *
 *   k6 run --env PROFILE=smoke load-tests/scenarios/bot-games.ts
 */
import { env, paceOf } from '../k6/config.ts';
import { botGame, iteration } from '../k6/flows.ts';
import {
  checkBeforeRun,
  limit,
  optionsOf,
  peakOf,
  planFor,
  report,
  usersScenario,
} from '../k6/run.ts';

const plan = planFor(3);
const pace = paceOf({ thinkMinMs: 1000, thinkMaxMs: 4000, plies: 30 });
const levels = (env.LEVELS ?? '1,2,3,4,5,6,7,8').split(',').map(Number);

export const options = optionsOf(
  { bot_games: usersScenario('play', plan) },
  {
    move_round_trip: [limit('p(95)<150')],
    // The slowest level thinks for BOT_MAX_MOVETIME_MS (1.5 s) after a 0.4 s human pause.
    bot_answer: [limit('p(95)<3000')],
  },
);

export function setup() {
  checkBeforeRun('B bot games', peakOf(plan));
}

export function play() {
  return iteration('bot-games', () => botGame(pace, levels));
}

export const handleSummary = report('B: games against the computer');
