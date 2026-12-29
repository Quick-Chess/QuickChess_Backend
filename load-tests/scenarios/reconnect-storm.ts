/**
 * Scenario F (GitHub issue #257): every connection drops and comes back at the same moment,
 * like a server reload or a network blip. TARGET games (default 50; smoke: 1) start over the
 * first SPREAD_SECONDS (default 30), play 4 moves, and at STORM_AFTER_SECONDS (default 75) all
 * their connections close and reopen at once; then 4 more moves and a resignation. Measures
 * reconnect_time (a new connection → its game_state) and ws_connect.
 *
 *   k6 run --env PROFILE=smoke load-tests/scenarios/reconnect-storm.ts
 */
import exec from 'k6/execution';
import { env, paceOf, PROFILE } from '../k6/config.ts';
import { iteration, reconnectStorm } from '../k6/flows.ts';
import { pause } from '../k6/socket.ts';
import { checkBeforeRun, limit, optionsOf, report } from '../k6/run.ts';
import { readCount } from '../lib/profiles.ts';

const games = PROFILE === 'smoke' ? 1 : readCount(env.TARGET, 50);
const spreadSeconds = readCount(env.SPREAD_SECONDS, PROFILE === 'smoke' ? 1 : 30, 0);
const stormAfterSeconds = readCount(env.STORM_AFTER_SECONDS, PROFILE === 'smoke' ? 15 : 75);
const pace = paceOf({ thinkMinMs: 500, thinkMaxMs: 1500, plies: 8 });

export const options = optionsOf(
  {
    reconnect_storm: {
      executor: 'per-vu-iterations',
      exec: 'play',
      vus: games,
      iterations: 1,
      maxDuration: `${stormAfterSeconds + 180}s`,
    },
  },
  { reconnect_time: [limit('p(95)<2000')] },
);

export function setup() {
  checkBeforeRun('F reconnect storm', games);
}

export async function play() {
  const vu = exec.vu.idInTest;
  await pause(((vu - 1) * spreadSeconds * 1000) / games);
  const stormAt = exec.scenario.startTime + stormAfterSeconds * 1000;
  await iteration('reconnect-storm', () => reconnectStorm(pace, stormAt));
}

export const handleSummary = report('F: reconnect storm');
