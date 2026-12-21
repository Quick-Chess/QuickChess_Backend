/**
 * Jest configuration.
 *
 * Why the extra setup: this project is ESM ("type": "module") + TypeScript with `.js`
 * import paths. Jest was built for CommonJS, so it needs:
 *   1. ts-jest's ESM preset   → compiles .ts files and keeps them as ES modules
 *   2. --experimental-vm-modules (in the npm script) → lets Jest run ES modules
 *   3. moduleNameMapper       → maps `./env.js` imports back to `./env.ts` sources
 *
 * Written as .js (not .ts) on purpose: a jest.config.ts would require installing ts-node.
 *
 * @type {import('jest').Config}
 */
import { createDefaultEsmPreset } from 'ts-jest';

export default {
  // Because tsconfig.json has `isolatedModules: true`, ts-jest only transpiles (no
  // type-checking inside Jest) → much faster runs. `npm run typecheck` covers tests instead.
  ...createDefaultEsmPreset(),

  testEnvironment: 'node',
  // src is listed so coverage can find source files no test imports (and report them as 0%);
  // tests are still only the *.test.ts files, which all live under tests/.
  roots: ['<rootDir>/src', '<rootDir>/tests'],
  testMatch: ['**/*.test.ts'],

  // `import { x } from './file.js'` → resolve to ./file.ts
  moduleNameMapper: {
    '^(\\.{1,2}/.*)\\.js$': '$1',
  },

  // Runs before each test file, BEFORE any app module is imported.
  setupFiles: ['<rootDir>/tests/setup-env.ts'],
  // Runs before each test file, after setup-env.ts: installs the in-memory repositories.
  setupFilesAfterEnv: ['<rootDir>/tests/setup-repositories.ts'],

  // Reset mock call history between tests so tests can't affect each other.
  clearMocks: true,
  restoreMocks: true,

  // Coverage (only with --coverage; see the test:coverage scripts). Measured over every source
  // file, so files no test touches show up as 0% instead of being left out.
  collectCoverageFrom: ['src/**/*.ts', '!src/server.ts'],
  // html: the browsable report (coverage/index.html). text-summary: the totals in the terminal.
  // json-summary: the totals for scripts/test-reports.mjs.
  coverageReporters: ['html', 'text-summary', 'json-summary'],

  // npm run test:coverage (TEST_REPORTS=1, #121): coverage in reports/coverage and an HTML report
  // of every test in reports/tests, next to the summary page (scripts/test-reports.mjs).
  ...(process.env.TEST_REPORTS && {
    coverageDirectory: 'reports/coverage',
    reporters: [
      'default',
      [
        'jest-html-reporters',
        {
          publicPath: 'reports/tests',
          filename: 'index.html',
          pageTitle: 'QuickChess Backend: unit tests',
          expand: false,
        },
      ],
    ],
  }),
};
