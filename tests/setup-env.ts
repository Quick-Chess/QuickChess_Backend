/**
 * Test environment setup — runs before each test file, before any app code is imported.
 *
 * Every setting the app requires gets a test value here. src/config/env.ts also reads .env,
 * but never replaces a value that is already set, so a developer's .env can't change test
 * results (or reach the real database).
 */
import { TEST_ORIGIN } from './support/request.js';

Object.assign(process.env, {
  PORT: '3000', // tests don't open this port: they use supertest or a random port
  // The production value (one nginx): tests send X-Forwarded-For the way nginx does.
  TRUST_PROXY_HOPS: '1',
  MAX_LIVE_GAMES: '10', // no test has more than a few games in memory at once
  // The production values: tests check that normal play stays under them.
  WS_MESSAGES_PER_SECOND: '10',
  WS_MESSAGE_BURST: '20',
  WS_STRIKES_BEFORE_CLOSE: '3',
  WS_MAX_CONNECTIONS_PER_PLAYER: '4', // one connection per game (#220): 4 watched games reach it
  // Small, so the spectator tests can reach it (GitHub issue #201; production default 50).
  MAX_SPECTATORS_PER_GAME: '3',
  CORS_ORIGINS: TEST_ORIGIN,
  // 1.9.0, so the tests can check that 1.10.0 counts as newer (GitHub issue #100).
  MIN_ANDROID_VERSION: '1.9.0',
  // Tests never touch a database: this one points at a closed local port, nothing can be
  // reached there. Accounts and saved games live in memory instead (setup-repositories.ts).
  DATABASE_URL: 'postgresql://tests@127.0.0.1:1/no-database-in-tests',
  // Set so that a developer's .env (USE_TEST_DATABASE=true) can't add it: both set = refused.
  USE_TEST_DATABASE: 'false',
  BETTER_AUTH_SECRET: 'test-only-better-auth-secret-at-least-32-chars',
  BETTER_AUTH_URL: 'http://localhost:3000',
  // The default admin (GitHub issue #133): created only where a test calls ensureDefaultAdmin.
  ADMIN_USERNAME: 'admin',
  ADMIN_EMAIL: 'admin@example.com',
  ADMIN_PASSWORD: 'test-only-admin-password',
  // Blank = missing, so a developer's real keys in .env can't be used: tests never send email.
  AWS_REGION: '',
  AWS_ACCESS_KEY_ID: '',
  AWS_SECRET_ACCESS_KEY: '',
  MAIL_FROM: '',
});

// Keep test output clean: the app's log lines are not printed. Logger behavior is tested
// directly in its own test file (which captures the output itself).
console.log = () => {};
console.error = () => {};
