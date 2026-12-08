/**
 * drizzle-kit configuration: used by the db:* commands (generate, migrate, studio, check),
 * not by the running server.
 *
 *   npm run db:generate  schema files → a new SQL file in drizzle/ (no database needed)
 *   npm run db:migrate   runs the SQL files not yet applied, against the database
 *
 * Reads process.env directly (drizzle-kit loads this file on its own, outside the app), from
 * the same .env files as src/config/env.ts.
 *
 * Migrations use DATABASE_URL_DIRECT if set (Neon: the connection string WITHOUT "-pooler",
 * recommended for schema changes), else DATABASE_URL.
 */
import dotenv from 'dotenv';
import { defineConfig } from 'drizzle-kit';

dotenv.config({ path: ['.env.local', '.env'], quiet: true });

// db:generate needs no database, so it must work without a URL. Commands that connect fail
// against this placeholder, whose name says what's missing.
const url =
  process.env.DATABASE_URL_DIRECT?.trim() ||
  process.env.DATABASE_URL?.trim() ||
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
