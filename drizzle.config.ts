/**
 * drizzle-kit configuration: used by the db:* commands (generate, migrate, studio),
 * not by the running server.
 *
 *   npm run db:generate  schema files → a new SQL file in drizzle/ (no database needed)
 *   npm run db:migrate   runs the SQL files not yet applied, against the database
 *
 * Reads process.env directly (drizzle-kit loads this file on its own, outside the app), from
 * the same .env file as src/config/env.ts.
 *
 * Migrations use DATABASE_URL_DIRECT if set (Neon: the connection string WITHOUT "-pooler",
 * recommended for schema changes), else DATABASE_URL. They need the database OWNER.
 *
 * USE_TEST_DATABASE=true: the shared test database's role (user_dev) can't change the schema,
 * so contributors never migrate it: new migrations reach it automatically after a merge to main
 * (issue #46). db:studio still works there (it only reads and writes rows).
 */
import dotenv from 'dotenv';
import { defineConfig } from 'drizzle-kit';
import { TEST_DB_CONNECTION_URL } from './src/db/test_db.config.js';

dotenv.config({ path: '.env', quiet: true });

const ownerUrl = process.env.DATABASE_URL_DIRECT?.trim() || process.env.DATABASE_URL?.trim();
const useTestDatabase = process.env.USE_TEST_DATABASE?.trim() === 'true';

// Commands that change the schema need the owner; refuse them on the test database at once.
const changesSchema = ['migrate', 'push'].some((command) => process.argv.includes(command));
if (changesSchema && !ownerUrl && useTestDatabase) {
  throw new Error(
    'USE_TEST_DATABASE=true: the shared test database is migrated automatically after a merge ' +
      'to main (issue #46); contributors never migrate it. To try a migration, point ' +
      'DATABASE_URL (or DATABASE_URL_DIRECT) at your own Postgres instead.',
  );
}

// db:generate needs no database, so it must work without a URL. Commands that connect fail
// against this placeholder, whose name says what's missing.
const url =
  ownerUrl ||
  (useTestDatabase ? TEST_DB_CONNECTION_URL : undefined) ||
  'postgresql://DATABASE_URL-not-set';

export default defineConfig({
  dialect: 'postgresql',
  schema: './src/db/schema/index.ts',
  out: './drizzle', // the generated SQL files: keep them (and later commit them)
  dbCredentials: { url },
  casing: 'snake_case', // whiteUserId in TypeScript = white_user_id in SQL
  strict: true, // ask before running anything that deletes data
  verbose: true, // print the SQL it runs
});
