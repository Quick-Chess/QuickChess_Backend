import { describe, expect, it } from '@jest/globals';
import { createAccessToken, readAccessToken } from '../../../src/lib/auth/tokens.js';
import { authenticatePlayer } from '../../../src/services/players.service.js';

describe('authenticatePlayer', () => {
  it("a valid access token → the player and the token's expiry (GitHub issue #2)", async () => {
    const access = await createAccessToken({ userId: 'u1', username: 'alice' });
    const { expiresAt } = (await readAccessToken(access))!;

    expect(await authenticatePlayer({ access })).toEqual({
      player: { playerId: 'u1', name: 'alice' },
      sessionExpiresAt: expiresAt,
    });
  });

  it('no session, a bad token with a refresh token, a bad token alone → the problem', async () => {
    expect(await authenticatePlayer({})).toEqual({ problem: 'MISSING_TOKEN' });
    expect(await authenticatePlayer({ access: 'bad', refresh: 'x' })).toEqual({
      problem: 'TOKEN_EXPIRED',
    });
    expect(await authenticatePlayer({ access: 'bad' })).toEqual({ problem: 'INVALID_TOKEN' });
  });
});
