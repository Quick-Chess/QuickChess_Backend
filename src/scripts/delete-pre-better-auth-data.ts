/**
 * ONE-OFF (GitHub issue #131, removed in #161): delete the accounts made by the old sign-up and
 * their games (db/pre-better-auth-data.ts), on the production server, right after the deploy:
 *
 *   npm run db:delete-pre-better-auth-data -- --dry-run   count only: same deletes, rolled back
 *   npm run db:delete-pre-better-auth-data                delete
 *
 * Uses the server's own database settings (.env: DATABASE_URL). Refuses the shared test
 * database: its accounts belong to contributors and the nightly cleanup handles them.
 *
 * Exit code 1 on any failure.
 */
import pg from 'pg';
import { env } from '../config/env.js';
import { deletePreBetterAuthData } from '../db/pre-better-auth-data.js';
import { logger as rootLogger } from '../lib/logger/index.js';

const logger = rootLogger.child({ service: 'pre-better-auth-data' });

const dryRun = process.argv.includes('--dry-run');

if (env.databaseTarget === 'test') {
  logger.error('refused: this is the shared test database (USE_TEST_DATABASE=true)');
  process.exitCode = 1;
} else {
  const client = new pg.Client({
    connectionString: env.databaseUrl,
    // Neon may need a few seconds to wake a compute that scaled to zero.
    connectionTimeoutMillis: 30_000,
    application_name: 'quickchess-pre-better-auth-data',
  });
  try {
    await client.connect();
    const result = await deletePreBetterAuthData(client, { dryRun });
    logger.info(
      dryRun ? 'old accounts: dry run, nothing deleted' : 'old accounts and their games deleted',
      { ...result },
    );
  } catch (error) {
    logger.error('deleting the old accounts failed', { err: error });
    process.exitCode = 1;
  } finally {
    await client.end().catch(() => undefined);
  }
}
