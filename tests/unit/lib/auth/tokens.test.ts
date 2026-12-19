import { describe, expect, it } from '@jest/globals';
import {
  ACCESS_TOKEN_TTL_MS,
  createAccessToken,
  createRefreshToken,
  readAccessToken,
} from '../../../../src/lib/auth/tokens.js';

describe('readAccessToken (GitHub issue #2: the expiry)', () => {
  it('returns who the token belongs to and when it stops working', async () => {
    const before = Date.now();
    const token = await createAccessToken({ userId: 'u1', username: 'alice' });

    const contents = await readAccessToken(token);

    expect(contents).toMatchObject({ userId: 'u1', username: 'alice' });
    // The token stores whole seconds: up to 1 s earlier than the exact TTL.
    expect(contents!.expiresAt).toBeGreaterThan(before + ACCESS_TOKEN_TTL_MS - 1_000);
    expect(contents!.expiresAt).toBeLessThanOrEqual(Date.now() + ACCESS_TOKEN_TTL_MS);
  });

  it('a fake token or a refresh token → undefined', async () => {
    const refreshToken = await createRefreshToken({ userId: 'u1', tokenId: 'abcd' });

    expect(await readAccessToken('not-a-token')).toBeUndefined();
    expect(await readAccessToken(refreshToken)).toBeUndefined();
  });
});
