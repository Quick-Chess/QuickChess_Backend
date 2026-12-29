/**
 * Scenario G (GitHub issue #257): A + B + C together for a long time (SOAK_MINUTES, default
 * 90), to find slow growth: memory, timers, the in-memory maps. HUMAN_GAMES (default 10)
 * games between people, BOT_GAMES (3) against the computer, SPECTATORS (20) watching one public
 * game. Watch the server's memory over the run (pm2 monit, or the EC2 metrics).
 * PROFILE=smoke runs each part with one user for 30 s.
 *
 *   k6 run --env PROFILE=soak load-tests/scenarios/soak.ts
 */
import { env, paceOf, PROFILE } from '../k6/config.ts';
import { botGame, hostPublicGame, humanGame, iteration, spectate } from '../k6/flows.ts';
import {
  checkBeforeRun,
  limit,
  optionsOf,
  peakOf,
  planSeconds,
  report,
  soloScenario,
  usersScenario,
} from '../k6/run.ts';
import { buildPlan, readCount, readProfileOptions } from '../lib/profiles.ts';

const profile = PROFILE === 'smoke' ? 'smoke' : 'soak';
const planOf = (name: string, fallback: number) =>
  buildPlan(
    profile,
    readProfileOptions({ ...env, TARGET: String(readCount(env[name], fallback)) }, fallback),
  );
const human = planOf('HUMAN_GAMES', 10);
const bot = planOf('BOT_GAMES', 3);
const spectators = planOf('SPECTATORS', 20);

const humanPace = paceOf({ thinkMinMs: 2000, thinkMaxMs: 10_000, plies: 60 });
const botPace = paceOf({ thinkMinMs: 1000, thinkMaxMs: 4000, plies: 30 });
const hostPace = paceOf(
  { thinkMinMs: 2000, thinkMaxMs: 4000, plies: 200 },
  { thinkMinMs: 500, thinkMaxMs: 1000, plies: 40 },
);
const levels = (env.LEVELS ?? '1,2,3,4,5,6,7,8').split(',').map(Number);

export const options = optionsOf(
  {
    human_games: usersScenario('humanGames', human),
    bot_games: usersScenario('botGames', bot),
    host: soloScenario('host', planSeconds(spectators) + 30),
    spectators: { ...usersScenario('watch', spectators), startTime: '10s' },
  },
  {
    move_round_trip: [limit('p(95)<150')],
    move_delivered: [limit('p(95)<200')],
    bot_answer: [limit('p(95)<3000')],
  },
);

export function setup() {
  checkBeforeRun('G soak', peakOf(human) + peakOf(bot) + 1 + peakOf(spectators));
}

export function humanGames() {
  return iteration('human-games', () => humanGame(humanPace));
}

export function botGames() {
  return iteration('bot-games', () => botGame(botPace, levels));
}

export function host() {
  return iteration('host', () => hostPublicGame(hostPace));
}

export function watch() {
  return iteration('spectator', () => spectate());
}

export const handleSummary = report('G: soak');
