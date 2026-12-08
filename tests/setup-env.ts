/**
 * Test environment setup — runs before each test file, before any app code is imported.
 *
 * With NODE_ENV=test, src/config/env.ts does NOT load .env files, so a developer's
 * personal settings can't change test results. Every other setting uses its default.
 */

// Jest sets NODE_ENV=test itself; make it explicit (this is what skips the .env files).
process.env.NODE_ENV = 'test';

// Keep test output clean. Logger behavior is tested directly in its own test file.
process.env.LOG_LEVEL = 'silent';

// Tests never touch the real database (even if DATABASE_URL is set in the shell). The app
// requires a URL, so this one points at a closed local port: nothing can be reached there.
// Accounts and saved games live in memory instead (tests/setup-repositories.ts).
process.env.DATABASE_URL = 'postgresql://tests@127.0.0.1:1/no-database-in-tests';
