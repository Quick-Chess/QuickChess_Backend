/**
 * Delete data older than 7 days from the shared TEST database (db/test-db-cleanup.ts):
 *
 *   npm run db:cleanup-test              delete
 *   npm run db:cleanup-test -- --dry-run count only: same deletes, rolled back
 *
 * Run every night at 00:00 IST by .github/workflows/test-db-cleanup.yml (docs/test-database.md).
 *
 * Needs no .env: it connects only with the committed test URL, never DATABASE_URL, so no
 * setting can point it at production. It deliberately doesn't import config/env.ts (which needs
 * every server setting) or db/client.ts (the server's pool).
 *
 * Exit code 1 on any failure, so the scheduled run shows as failed.
 */
import pg from 'pg';
import { cleanTestDatabase } from '../db/test-db-cleanup.js';
import { TEST_DB_CONNECTION_URL } from '../db/test_db.config.js';
import { logger as rootLogger } from '../lib/logger/index.js';

const logger = rootLogger.child({ service: 'test-db-cleanup' });

const dryRun = process.argv.includes('--dry-run');

const client = new pg.Client({
  connectionString: TEST_DB_CONNECTION_URL,
  // Neon may need a few seconds to wake a compute that scaled to zero.
  connectionTimeoutMillis: 30_000,
  application_name: 'quickchess-test-db-cleanup',
});

try {
  await client.connect();
  const result = await cleanTestDatabase(client, { dryRun });
  logger.info(
    dryRun ? 'test database cleanup: dry run, nothing deleted' : 'test database cleaned',
    {
      ...result,
    },
  );
} catch (error) {
  logger.error('test database cleanup failed', { err: error });
  process.exitCode = 1;
} finally {
  await client.end().catch(() => undefined);
}
