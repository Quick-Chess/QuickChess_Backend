/**
 * Deletes the accounts made by the old sign-up, and their games (GitHub issue #131).
 *
 * ONE-OFF, run once on the production server right after #131's deploy (src/scripts/
 * delete-pre-better-auth-data.ts), then removed with the /auth wrappers (#161).
 *
 * Why: since #131 every sign-in is better-auth's, which checks the password in `accounts`. An
 * account made by the old /auth/signup has its password only in users.password_hash, so it can't
 * sign in any more, and its username and email would stay taken. Production had two such
 * accounts, which simply sign up again; copying their hashes was decided against (DECISIONS.md,
 * #130's step).
 *
 * Which accounts: those WITHOUT a better-auth login (no `accounts` row). An account created after
 * the switch-over always has one, so running this late or twice deletes nothing it shouldn't.
 * Their games go too (moves with them, ON DELETE CASCADE): left alone they would stay as games
 * with no players. Their logins (refresh_tokens, sessions) go with the user (CASCADE).
 * Never touched: logs and insight_snapshots. Admins (users with role 'admin' since #133) always
 * have an `accounts` row, so they are never among them.
 *
 * All in one transaction (all or nothing). The dry run runs the same deletes and rolls back, so
 * its counts are exact.
 */
import type { SqlClient } from './test-db-cleanup.js';

/** Accounts made by the old sign-up: no better-auth login. */
const OLD_ACCOUNTS =
  'select id from users where not exists (select 1 from accounts where accounts.user_id = users.id)';

/** What is deleted, in this order: the games first, while their players can still be found. */
export const DELETE_STEPS = [
  {
    table: 'games',
    where: `white_user_id in (${OLD_ACCOUNTS}) or black_user_id in (${OLD_ACCOUNTS})`,
  },
  { table: 'users', where: `id in (${OLD_ACCOUNTS})` },
] as const;

export type DeletedTable = (typeof DELETE_STEPS)[number]['table'];

export interface DeleteResult {
  /** Rows deleted (dry run: that would be deleted) per table. */
  deleted: Record<DeletedTable, number>;
  dryRun: boolean;
}

export async function deletePreBetterAuthData(
  client: SqlClient,
  { dryRun }: { dryRun: boolean },
): Promise<DeleteResult> {
  await client.query('begin');
  try {
    const deleted = {} as Record<DeletedTable, number>;
    for (const step of DELETE_STEPS) {
      const result = await client.query(`delete from ${step.table} where ${step.where}`);
      deleted[step.table] = result.rowCount ?? 0;
    }
    await client.query(dryRun ? 'rollback' : 'commit');
    return { deleted, dryRun };
  } catch (error) {
    await client.query('rollback').catch(() => undefined); // the first error is the one to report
    throw error;
  }
}
