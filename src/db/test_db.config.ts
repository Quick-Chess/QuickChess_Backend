/**
 * The shared TEST database: used by the whole app when .env has USE_TEST_DATABASE=true
 * (see config/env.ts). Contributors need no database of their own and no credentials.
 *
 * ⚠️ This URL is PUBLIC on purpose: this repository is open source, so anyone can read it.
 * That is safe only because of how the database is set up (issue #48):
 *   - its own Neon project, separate from production: using it up can't affect production;
 *   - the role `user_dev` can only read and write rows (SELECT, INSERT, UPDATE, DELETE). It
 *     can't TRUNCATE, DROP or ALTER tables, create tables, or create roles or databases;
 *   - at most 10 connections, and statements stop after 30 s.
 *
 * So treat everything in it as public: never sign up with a real email or a real password.
 * Data older than 7 days is deleted every night (issue #46). Logs are never saved in it.
 *
 * Never put a production or owner (neondb_owner) connection string in this file.
 *
 * pooler host (-pooler): many short-lived connections from many contributors.
 * sslmode=verify-full: encrypted, and Neon's certificate is checked.
 */
export const TEST_DB_CONNECTION_URL =
  'postgresql://user_dev:s61Rjj-S6kGkPPfUZLIDaW734vTC4xrY@ep-little-morning-bilz47y0-pooler.c-5.ap-southeast-1.aws.neon.tech/neondb?sslmode=verify-full';

/**
 * Every email verification code on the test database (GitHub issue #18): the end-to-end tests and
 * contributors have no inbox to read one from. Used only with USE_TEST_DATABASE=true
 * (config/env.ts); any other database, production's included, gets random codes.
 */
export const TEST_VERIFICATION_CODE = '123456';
