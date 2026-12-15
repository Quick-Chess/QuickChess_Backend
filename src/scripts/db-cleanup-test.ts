/**
 * Delete test data older than 7 days from the shared TEST database. Run daily by cron on EC2
 * (see README, "Test database cleanup"):
 *
 *   npm run build && npm run db:cleanup-test
 *
 * Deletes, in one transaction (all or nothing):
 *   - games that ended more than 7 days ago (their moves go with them)
 *   - users created more than 7 days ago (their login sessions go with them; their newer games
 *     stay, without the player)
 *   - expired login sessions (refresh tokens)
 *   - log entries older than 7 days
 * Admin users are kept.
 *
 * Safety: the database is TEST_DATABASE_URL, read here and not in config/env.ts because only
 * this script uses it. The script refuses to run when it is missing, when it is the same as
 * DATABASE_URL (the server's database: production on EC2), or when the database isn't tagged
 * 'test' (db/environment.ts). Then nothing is deleted.
 */
import { lt } from 'drizzle-orm';
import { env } from '../config/env.js';
import { openDatabase } from '../db/client.js';
import { databaseEnvironmentProblem } from '../db/environment.js';
import { games, logs, refreshTokens, users } from '../db/schema/index.js';
import { logger as rootLogger } from '../lib/logger/index.js';

const RETENTION_DAYS = 7;
const DAY_MS = 24 * 60 * 60 * 1000;

const logger = rootLogger.child({ service: 'db-cleanup' });

/** The test database's connection string, or an error saying why it can't be used. */
function testDatabaseUrl(): string {
  const url = process.env.TEST_DATABASE_URL?.trim();
  if (!url) throw new Error('TEST_DATABASE_URL is not set: add it to .env. Nothing was deleted.');
  if (url === env.DATABASE_URL.trim()) {
    throw new Error(
      'TEST_DATABASE_URL is the same as DATABASE_URL (the server database). Nothing was deleted.',
    );
  }
  return url;
}

async function cleanUp(): Promise<void> {
  const database = openDatabase(testDatabaseUrl());
  try {
    const problem = databaseEnvironmentProblem('test-cleanup', await database.readEnvironment());
    if (problem) throw new Error(problem);

    const now = new Date();
    const cutoff = new Date(now.getTime() - RETENTION_DAYS * DAY_MS);

    const deleted = await database.db.transaction(async (tx) => ({
      // Games first: a deleted user's games older than the cutoff go too, not just unlinked.
      games: (await tx.delete(games).where(lt(games.endedAt, cutoff))).rowCount ?? 0,
      users: (await tx.delete(users).where(lt(users.createdAt, cutoff))).rowCount ?? 0,
      refreshTokens:
        (await tx.delete(refreshTokens).where(lt(refreshTokens.expiresAt, now))).rowCount ?? 0,
      logs: (await tx.delete(logs).where(lt(logs.loggedAt, cutoff))).rowCount ?? 0,
    }));

    logger.info('test database cleaned', {
      olderThan: cutoff.toISOString(),
      deleted,
    });
  } finally {
    await database.close();
  }
}

try {
  await cleanUp();
} catch (error) {
  logger.error('test database cleanup failed', { err: error });
  process.exitCode = 1;
}
