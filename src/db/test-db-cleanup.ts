/**
 * Deletes data older than 7 days from the shared TEST database, in one transaction (all or
 * nothing). Run every night by .github/workflows/test-db-cleanup.yml through
 * `npm run db:cleanup-test` (src/scripts/db-cleanup-test.ts); see docs/test-database.md.
 *
 * Safety: this file and the script never read .env, DATABASE_URL or config/env.ts. They connect
 * only with the committed test URL (db/test_db.config.ts), and refuse to delete anything unless
 * the connected role is the test role, `user_dev`, which exists only on the test database.
 *
 * The cutoff is computed by the database (`now()`, which stays the same for the whole
 * transaction), so the clock of the machine running this doesn't matter, and every table uses
 * the same cutoff.
 */

/** How long test data is kept. */
export const RETENTION_DAYS = 7;

/** The only role this cleanup runs as: the shared test database's restricted role. */
export const TEST_DATABASE_ROLE = 'user_dev';

const CUTOFF = `now() - interval '${RETENTION_DAYS} days'`;

/**
 * Accounts kept however old: the end-to-end suite's permanent test users (QuickChess_E2E,
 * GitHub issue #110). Their games and logins are still pruned like everyone else's.
 */
export const KEPT_USERNAME_PREFIX = 'e2e_';
// LIKE pattern with "_" escaped: exactly the prefix, not "e2e" + any character.
const KEPT_USERNAMES = `'${KEPT_USERNAME_PREFIX.replace(/_/g, '\\_')}%' escape '\\'`;

/**
 * What is deleted, in this order. Games before users: a user's games older than the cutoff are
 * deleted, not just unlinked. Not listed, so never touched: admin_users (admins are kept), and
 * games still being played (they live in memory, not in the database).
 */
export const CLEANUP_STEPS = [
  // Finished games (their moves go with them: ON DELETE CASCADE).
  { table: 'games', where: `ended_at < ${CUTOFF}` },
  // Accounts (their logins go with them; their newer games stay, with the player set to null),
  // except the end-to-end test accounts.
  { table: 'users', where: `created_at < ${CUTOFF} and username not like ${KEPT_USERNAMES}` },
  // Logins that have expired (normally none left: they are renewed or deleted with the user).
  { table: 'refresh_tokens', where: 'expires_at < now()' },
  // Log entries (normally none: logs are never saved in the test database).
  { table: 'logs', where: `logged_at < ${CUTOFF}` },
] as const;

export type CleanupTable = (typeof CLEANUP_STEPS)[number]['table'];

/** The part of a pg client this needs (a fake one in tests). */
export interface SqlClient {
  query<Row extends object = Record<string, unknown>>(
    sql: string,
  ): Promise<{ rows: Row[]; rowCount: number | null }>;
}

export interface CleanupResult {
  /** Rows deleted (dry run: that would be deleted) per table. */
  deleted: Record<CleanupTable, number>;
  /** Everything older than this was deleted (ISO time, from the database's clock). */
  olderThan: string;
  dryRun: boolean;
}

/**
 * Delete test data older than RETENTION_DAYS. With `dryRun`, run exactly the same deletes and
 * then roll them back, so the counts are exact and nothing changes.
 * Throws (after rolling back) if the role isn't TEST_DATABASE_ROLE or any statement fails.
 */
export async function cleanTestDatabase(
  client: SqlClient,
  { dryRun }: { dryRun: boolean },
): Promise<CleanupResult> {
  await client.query('begin');
  try {
    const { rows } = await client.query<{ role: string; cutoff: Date | string }>(
      `select current_user as role, ${CUTOFF} as cutoff`,
    );
    const row = rows[0];
    if (row?.role !== TEST_DATABASE_ROLE) {
      throw new Error(
        `Connected as "${row?.role}", not "${TEST_DATABASE_ROLE}": this is not the shared test ` +
          'database, so nothing was deleted.',
      );
    }

    const deleted = {} as Record<CleanupTable, number>;
    for (const step of CLEANUP_STEPS) {
      const result = await client.query(`delete from ${step.table} where ${step.where}`);
      deleted[step.table] = result.rowCount ?? 0;
    }

    await client.query(dryRun ? 'rollback' : 'commit');
    return { deleted, olderThan: new Date(row.cutoff).toISOString(), dryRun };
  } catch (error) {
    await client.query('rollback').catch(() => undefined); // the first error is the one to report
    throw error;
  }
}
