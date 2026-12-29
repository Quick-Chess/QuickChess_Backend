/**
 * The load-test accounts (GitHub issue #257): `<prefix>001`, `<prefix>002`, …, all with the one
 * password in LOADTEST_PASSWORD. Pure: the unit tests check it.
 *
 * Every virtual user owns two accounts, so no two users ever share one (each account may have
 * one game at a time, and a sign-in ends the account's other sessions): user 1 has accounts 1
 * and 2, user 2 has 3 and 4, and so on. A scenario that needs one account per user uses the
 * first. A test with N users at its peak needs 2 × N accounts.
 */

export const DEFAULT_PREFIX = 'loadtest-';

/** The username of account `index` (1-based), e.g. "loadtest-007". */
export function accountName(prefix: string, index: number): string {
  if (!Number.isInteger(index) || index < 1) throw new Error(`Bad account number ${index}`);
  return `${prefix}${String(index).padStart(3, '0')}`;
}

/** The two account numbers of virtual user `vu` (1-based, k6's exec.vu.idInTest). */
export function accountsOfUser(vu: number): [number, number] {
  if (!Number.isInteger(vu) || vu < 1) throw new Error(`Bad virtual user ${vu}`);
  return [2 * vu - 1, 2 * vu];
}

/** The accounts a test needs for `peakUsers` users at once. */
export function accountsNeeded(peakUsers: number): number {
  return 2 * peakUsers;
}

/** The email of a load-test account: sign-up needs one; nothing is ever sent to it. */
export function accountEmail(username: string, domain: string): string {
  return `${username}@${domain}`;
}
