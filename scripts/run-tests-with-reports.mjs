/**
 * `npm run test:coverage`: all tests with coverage and an HTML test report, then the summary and
 * landing page (test-reports.mjs) EVEN WHEN TESTS FAIL, so the report shows what failed (#121).
 * Exits with the tests' own exit code. Extra arguments go to Jest (e.g. a path).
 */
import { spawnSync } from 'node:child_process';

const JEST = [
  'npm test --',
  '--coverage --json --outputFile=reports/tests/results.json',
  ...process.argv.slice(2),
].join(' ');

// TEST_REPORTS: jest.config.js switches the coverage folder and adds the HTML reporter.
const tests = spawnSync(JEST, {
  stdio: 'inherit',
  shell: true,
  env: { ...process.env, TEST_REPORTS: '1' },
});
const reports = spawnSync('node scripts/test-reports.mjs', { stdio: 'inherit', shell: true });
process.exit((tests.status ?? 1) || (reports.status ?? 0));
