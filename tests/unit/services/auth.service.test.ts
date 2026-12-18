/**
 * Logout tells the WebSocket layer whose login ended (GitHub issue #2). Uses the in-memory
 * repositories (tests/setup-repositories.ts).
 */
import { afterAll, afterEach, describe, expect, it } from '@jest/globals';
import { createRefreshToken } from '../../../src/lib/auth/tokens.js';
import { logout } from '../../../src/services/auth.service.js';
import { issueTokens, renewTokens } from '../../../src/services/refresh-tokens.service.js';
import { onSessionEnded } from '../../../src/services/session-events.js';
import { memoryUsersRepository } from '../../support/memory-repositories.js';

const ended: string[] = [];
const stopListening = onSessionEnded((userId) => ended.push(userId));

afterEach(() => {
  ended.length = 0;
});

afterAll(() => stopListening());

let created = 0;
function createUser() {
  const name = `logout${++created}`;
  return memoryUsersRepository.createUser({
    username: name,
    email: `${name}@example.com`,
    passwordHash: 'not-a-real-hash',
  });
}

describe('logout', () => {
  it("deletes this device's login and announces the user's session ended", async () => {
    const user = await createUser();
    const { refreshToken } = await issueTokens(user);

    await logout({ refresh: refreshToken });

    expect(ended).toEqual([user.id]);
    await expect(renewTokens(refreshToken)).rejects.toMatchObject({ code: 'INVALID_TOKEN' });
  });

  it("another device's login keeps working", async () => {
    const user = await createUser();
    const device1 = await issueTokens(user);
    const device2 = await issueTokens(user);

    await logout({ refresh: device1.refreshToken });

    await expect(renewTokens(device2.refreshToken)).resolves.toBeDefined();
  });

  it('no refresh token, or a fake one → nothing announced', async () => {
    await logout({});
    await logout({ refresh: 'not-a-token' });
    await logout({ access: 'whatever' });

    expect(ended).toEqual([]);
  });

  it('a genuine refresh token whose login is already gone → nothing announced', async () => {
    // E.g. a second tab logging out again: no login ended, so the user's other devices'
    // connections must not be closed.
    const stale = await createRefreshToken({ userId: 'u2', tokenId: 'gone' });

    await logout({ refresh: stale });

    expect(ended).toEqual([]);
  });

  it('logging out twice with the same token announces it once', async () => {
    const user = await createUser();
    const { refreshToken } = await issueTokens(user);

    await logout({ refresh: refreshToken });
    await logout({ refresh: refreshToken });

    expect(ended).toEqual([user.id]);
  });

  it('a token replaced by a renewal → nothing announced', async () => {
    const user = await createUser();
    const { refreshToken: old } = await issueTokens(user);
    await renewTokens(old);

    await logout({ refresh: old });

    expect(ended).toEqual([]);
  });
});
