/**
 * Passwords: bcrypt, for better-auth (GitHub issue #130), players and admins alike (#133).
 */
import { describe, expect, it } from '@jest/globals';
import { hashPassword, verifyPassword } from '../../../../src/lib/auth/password.js';

describe('verifyPassword (better-auth)', () => {
  it('true for the password the hash was made from, false otherwise', async () => {
    const hash = await hashPassword('password123');
    expect(hash).toMatch(/^\$2b\$12\$/); // bcrypt, 12 rounds
    expect(await verifyPassword('password123', hash)).toBe(true);
    expect(await verifyPassword('password124', hash)).toBe(false);
  });
});
