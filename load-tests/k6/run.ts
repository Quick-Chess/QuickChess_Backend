/**
 * The parts every scenario shares (GitHub issue #257): its k6 scenario from the profile, the
 * thresholds (a failed one stops the run when ABORT_ON_FAIL is on, so production isn't pushed
 * further than needed), the check before the run, and the report.
 */
import http from 'k6/http';
import exec from 'k6/execution';
import { accountsNeeded } from '../lib/accounts.ts';
import { buildPlan, peakOf, planSeconds, readProfileOptions, type Plan } from '../lib/profiles.ts';
import { summaryMarkdown, TREND_STATS, type SummaryData } from '../lib/summary.ts';
import {
  ABORT_ON_FAIL,
  ACCOUNT_COUNT,
  BASE_URL,
  env,
  PASSWORD,
  PROFILE,
  PREFIX,
  SUMMARY_DIR,
} from './config.ts';

/** How long a virtual user may finish its game after its stage ends. */
const GRACE = '3m';

/** The plan of the profile (PROFILE) with the scenario's default target. */
export function planFor(defaultTarget: number): Plan {
  return buildPlan(PROFILE, readProfileOptions(env, defaultTarget));
}

/** A k6 scenario of virtual users following `plan`, running the exported function `exec`. */
export function usersScenario(execName: string, plan: Plan) {
  return {
    executor: 'ramping-vus',
    exec: execName,
    startVUs: plan.start,
    stages: plan.stages,
    gracefulRampDown: GRACE,
    gracefulStop: GRACE,
  };
}

/** A k6 scenario of requests per second following `plan` (the sign-in burst). */
export function rateScenario(execName: string, plan: Plan) {
  const peak = peakOf(plan);
  return {
    executor: 'ramping-arrival-rate',
    exec: execName,
    startRate: plan.start,
    timeUnit: '1s',
    stages: plan.stages,
    preAllocatedVUs: Math.max(2, peak * 2),
    maxVUs: Math.max(10, peak * 10),
    gracefulStop: '30s',
  };
}

/** One virtual user running all along: `seconds` long, plus the grace time. */
export function soloScenario(execName: string, seconds: number) {
  return {
    executor: 'constant-vus',
    exec: execName,
    vus: 1,
    duration: `${seconds}s`,
    gracefulStop: GRACE,
  };
}

/** A threshold that stops the run when it fails (after the first minute), if ABORT_ON_FAIL. */
export function limit(expression: string) {
  return ABORT_ON_FAIL
    ? { threshold: expression, abortOnFail: true, delayAbortEval: '1m' }
    : expression;
}

/** The thresholds every scenario has: under 1 % of steps fail. */
export const COMMON_THRESHOLDS = { failed_actions: [limit('rate<0.01')] };

/** The options of a scenario file. */
export function optionsOf(
  scenarios: Record<string, unknown>,
  thresholds: Record<string, unknown[]>,
) {
  return {
    scenarios,
    thresholds: { ...COMMON_THRESHOLDS, ...thresholds },
    summaryTrendStats: TREND_STATS,
    setupTimeout: '1m',
  };
}

/**
 * Before the run: the settings are complete, the server answers, and there are enough accounts
 * for `peakUsers` virtual users (two each). Stops the test otherwise.
 */
export function checkBeforeRun(
  name: string,
  peakUsers: number,
  accounts = accountsNeeded(peakUsers),
) {
  const problems: string[] = [];
  if (!PASSWORD) problems.push('LOADTEST_PASSWORD is not set');
  // The last account is the live dashboard's (scripts/load/dashboard.ts, #264): never played with.
  if (ACCOUNT_COUNT - 1 < accounts) {
    problems.push(
      `${accounts + 1} accounts are needed (${PREFIX}001 …, the last for the dashboard), LOADTEST_COUNT is ${ACCOUNT_COUNT}`,
    );
  }
  const health = http.get(`${BASE_URL}/health`, { tags: { name: 'GET /health' } });
  if (health.status !== 200) problems.push(`GET ${BASE_URL}/health answered ${health.status}`);
  if (problems.length > 0) exec.test.abort(`${name}: ${problems.join('; ')}`);
  console.log(`${name}: profile ${PROFILE}, up to ${peakUsers} users, ${BASE_URL}`);
}

/** The run's length in seconds, for a scenario that runs along the others (the host in C). */
export { planSeconds, peakOf };

/** handleSummary: the report on screen, in summary.md and in summary.json (SUMMARY_DIR). */
export function report(title: string) {
  return (data: SummaryData) => {
    const markdown = summaryMarkdown(`${title} (${PROFILE})`, data);
    return {
      stdout: `\n${markdown}\n`,
      [`${SUMMARY_DIR}/summary.md`]: markdown,
      [`${SUMMARY_DIR}/summary.json`]: JSON.stringify(data, null, 2),
    };
  };
}
