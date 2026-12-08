/**
 * Password hashing (bcrypt, a slow one-way hash). Taken from demo-framework.
 *
 * Real passwords are never stored, only a hash. A hash can't be turned back into the
 * password; at login the typed password is hashed and compared.
 *
 * This is the ONLY file that knows we use bcrypt.
 */
import bcrypt from 'bcryptjs';

// How slow each hash is. Every +1 doubles the time. 12 ≈ a fraction of a second:
// fine for one login, very slow for an attacker guessing millions of passwords.
const SALT_ROUNDS = 12;

/** Turn a password into a hash to store (sign-up). */
export async function hashPassword(password: string): Promise<string> {
  return bcrypt.hash(password, SALT_ROUNDS);
}

/** Check a typed password against a stored hash (login). */
export async function verifyPassword(password: string, hash: string): Promise<boolean> {
  return bcrypt.compare(password, hash);
}

// A real bcrypt hash of a throwaway password, with the SAME cost ("$12$") as SALT_ROUNDS,
// so checking against it takes as long as a real check. Regenerate if SALT_ROUNDS changes:
//   node -e "import('bcryptjs').then(m => console.log(m.default.hashSync('x', <rounds>)))"
export const DUMMY_HASH = '$2b$12$/lHbA6KG5.QUc4xRKg50ruAmgn8tq6FgBAbiY2TEjH0Xq5h4ctNIu';

/**
 * Spend the same time as verifyPassword and throw the result away. Login calls this when the
 * user does NOT exist, so "no such user" and "wrong password" take the same time and can't be
 * told apart by measuring the response time.
 */
export async function verifyPasswordDummy(password: string): Promise<void> {
  await bcrypt.compare(password, DUMMY_HASH);
}
