/**
 * Password hashing with bcrypt, a deliberately slow one-way hash: only the hash is stored.
 *
 * This is the only file that knows we use bcrypt. It is the native package, which hashes on other
 * threads: the pure-JavaScript one (bcryptjs) stopped every game while it worked.
 */
import bcrypt from 'bcrypt';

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
