/**
 * Scenario E (GitHub issue #257): sign-ins per second (TARGET, default 5), random load-test
 * accounts. Measures sign_in_time (password hashing and the database). The sign-in limit per
 * address (RATE_LIMIT_SIGN_IN, 10 in 15 minutes) answers 429, counted in `refused`: k6 sends
 * everything from one address, so raise the limit for this run to measure the server, or keep
 * it to see that it refuses cleanly.
 *
 * Run it alone: a sign-in ends the account's other sessions, so it would sign the other
 * scenarios' accounts out.
 *
 *   k6 run --env PROFILE=smoke load-tests/scenarios/sign-in-burst.ts
 */
import { signInOnce } from '../k6/flows.ts';
import {
  checkBeforeRun,
  limit,
  optionsOf,
  peakOf,
  planFor,
  rateScenario,
  report,
} from '../k6/run.ts';

const plan = planFor(5);

export const options = optionsOf(
  { sign_in_burst: rateScenario('signIn', plan) },
  { sign_in_time: [limit('p(95)<1000')] },
);

export function setup() {
  checkBeforeRun('E sign-in burst', peakOf(plan), 1);
}

export function signIn() {
  signInOnce();
}

export const handleSummary = report('E: sign-in burst');
