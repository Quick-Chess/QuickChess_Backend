/**
 * Passwords: bcrypt for both sign-ins (GitHub issue #130). better-auth checks with
 * verifyPassword; the old login refuses accounts whose password is only in better-auth's
 * `accounts` (no password_hash).
 */
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import bcrypt from 'bcrypt';
import {
  checkLoginPassword,
  hashPassword,
  verifyPassword,
} from '../../../../src/lib/auth/password.js';

describe('verifyPassword (better-auth)', () => {
  it('true for the password the hash was made from, false otherwise', async () => {
    const hash = await hashPassword('password123');
    expect(hash).toMatch(/^\$2b\$12\$/); // bcrypt, 12 rounds
    expect(await verifyPassword('password123', hash)).toBe(true);
    expect(await verifyPassword('password124', hash)).toBe(false);
  });
});

describe('checkLoginPassword (the old /auth/login)', () => {
  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('an account without a password hash → 401 INVALID_CREDENTIALS, like a wrong password', async () => {
    await expect(
      checkLoginPassword('password123', { username: 'dan', passwordHash: null }),
    ).rejects.toMatchObject({ statusCode: 401, code: 'INVALID_CREDENTIALS' });
  });

  it('an account without a password hash is refused even if the dummy hash matches', async () => {
    // Whoever knows the dummy hash's password must not get into a better-auth account here.
    const compare = jest.spyOn(bcrypt, 'compare') as unknown as jest.Mock<() => Promise<boolean>>;
    compare.mockResolvedValue(true);
    await expect(
      checkLoginPassword('anything', { username: 'dan', passwordHash: null }),
    ).rejects.toMatchObject({ statusCode: 401, code: 'INVALID_CREDENTIALS' });
    expect(compare).toHaveBeenCalledTimes(1); // still checked, so it takes the same time
  });

  it('an account with its hash and the right password → that account', async () => {
    const account = { username: 'dan', passwordHash: await hashPassword('password123') };
    await expect(checkLoginPassword('password123', account)).resolves.toBe(account);
  });
});
