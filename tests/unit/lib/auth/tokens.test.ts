/**
 * The admin token (lib/auth/tokens.ts), the only JWT left since the players' sessions moved to
 * better-auth (GitHub issue #131).
 */
import { afterEach, describe, expect, it, jest } from '@jest/globals';
import { SignJWT } from 'jose';
import {
  ADMIN_TOKEN_TTL_MS,
  createAdminToken,
  readAdminToken,
} from '../../../../src/lib/auth/tokens.js';
import { env } from '../../../../src/config/env.js';

afterEach(() => {
  jest.useRealTimers();
});

describe('admin token', () => {
  it('holds the admin id', async () => {
    const token = await createAdminToken('admin-1');

    expect(await readAdminToken(token)).toBe('admin-1');
  });

  it('stops working after 8 hours', async () => {
    const token = await createAdminToken('admin-1');
    // jose reads the clock with new Date(): the whole clock is moved.
    jest.useFakeTimers({ now: Date.now() + ADMIN_TOKEN_TTL_MS + 1_000 });

    expect(await readAdminToken(token)).toBeUndefined();
  });

  it('a changed, fake or other-audience token → undefined', async () => {
    const token = await createAdminToken('admin-1');
    // A token signed with the same secret for the players' old audience (before #131).
    const accessToken = await new SignJWT({})
      .setProtectedHeader({ alg: 'HS256' })
      .setAudience('access')
      .setSubject('admin-1')
      .setExpirationTime('15m')
      .sign(new TextEncoder().encode(env.JWT_SECRET));

    expect(await readAdminToken(`${token.slice(0, -2)}xx`)).toBeUndefined();
    expect(await readAdminToken('not-a-token')).toBeUndefined();
    expect(await readAdminToken(accessToken)).toBeUndefined();
  });
});
