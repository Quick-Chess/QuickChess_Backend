/**
 * Password hashing with bcrypt, a deliberately slow one-way hash: only the hash is stored.
 *
 * This is the only file that knows we use bcrypt. It is the native package, which hashes on other
 * threads: the pure-JavaScript one (bcryptjs) stopped every game while it worked.
 */
import bcrypt from 'bcrypt';
import { UnauthorizedError } from '../errors/index.js';

// Every +1 doubles the time. 12 ≈ 0.2 s per hash: fine for one login, very slow for an attacker
// guessing millions of passwords.
const SALT_ROUNDS = 12;

/** bcrypt ignores everything after the first 72 bytes, so longer passwords are refused. */
export const MAX_PASSWORD_BYTES = 72;

export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, SALT_ROUNDS);
}

/** Whether `password` is the one `hash` was made from (better-auth's check, src/auth/auth.ts). */
export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

// A real hash of a throwaway password with the same cost ("$12$") as SALT_ROUNDS, so checking
// against it takes as long as a real check. Regenerate if SALT_ROUNDS changes:
//   node -e "import('bcrypt').then(m => console.log(m.default.hashSync('x', <rounds>)))"
const DUMMY_HASH = '$2b$12$/lHbA6KG5.QUc4xRKg50ruAmgn8tq6FgBAbiY2TEjH0Xq5h4ctNIu';

/**
 * Check a login: `account` is the one found for the typed username or email (undefined if none).
 * Returns the account if the password is right. Throws 401 INVALID_CREDENTIALS for both "no such
 * account" and "wrong password", and takes the same time for both, so nobody can find out which
 * usernames or emails exist. An account without a hash (created through better-auth, GitHub issue
 * #130, whose password is in `accounts`) can't log in here: it is checked against the dummy hash
 * for the timing, and refused whatever the result.
 */
export async function checkLoginPassword<Account extends { passwordHash: string | null }>(
  password: string,
  account: Account | undefined,
): Promise<Account> {
  const matches = await bcrypt.compare(password, account?.passwordHash ?? DUMMY_HASH);
  if (!account?.passwordHash || !matches) {
    throw new UnauthorizedError('Invalid login or password', { code: 'INVALID_CREDENTIALS' });
  }
  return account;
}
