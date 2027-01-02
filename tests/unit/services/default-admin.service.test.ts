/**
 * The default admin (GitHub issue #133, services/default-admin.service.ts): created at startup
 * from ADMIN_USERNAME / ADMIN_EMAIL / ADMIN_PASSWORD when no account has them, on the tests'
 * in-memory better-auth. The test settings (tests/setup-env.ts): admin, admin@example.com,
 * test-only-admin-password.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createApp } from '../../../src/app.js';
import { verifyPassword } from '../../../src/lib/auth/password.js';
import { setLogListener, type LogDetails } from '../../../src/lib/logger/index.js';
import { ensureDefaultAdmin } from '../../../src/services/default-admin.service.js';
import { createTestPlayer } from '../../support/players.js';
import { request } from '../../support/request.js';
import { authStore, clearUsers, storedUsers, testAuth } from '../../support/test-auth.js';

jest.setTimeout(20_000);

const ADMIN = {
  username: 'admin',
  email: 'admin@example.com',
  password: 'test-only-admin-password',
};

let logs: LogDetails[];
beforeEach(() => {
  clearUsers();
  logs = [];
  setLogListener((entry) => logs.push(entry.details));
});
afterEach(() => {
  setLogListener(undefined);
  jest.restoreAllMocks();
});

/** An account made directly in better-auth's store (no session), with this username and email. */
async function createAccount(username: string, email: string, role = 'user') {
  const context = await testAuth.$context;
  return context.internalAdapter.createUser(
    { username, displayUsername: username, name: username, email, emailVerified: false, role },
    { method: 'email-password' },
  );
}

describe('ensureDefaultAdmin', () => {
  it('no such account → created with role admin and the password, no session', async () => {
    await expect(ensureDefaultAdmin()).resolves.toBe('created');

    const [user] = storedUsers();
    expect(storedUsers()).toHaveLength(1);
    expect(user).toMatchObject({
      username: 'admin',
      email: ADMIN.email,
      role: 'admin',
      emailVerified: true, // it could not sign in otherwise (GitHub issue #18)
      verifiedAt: expect.anything(),
    });
    const [account] = authStore.account as {
      userId: string;
      providerId: string;
      password: string;
    }[];
    expect(account).toMatchObject({ userId: user!.id, providerId: 'credential' });
    expect(account!.password).not.toContain(ADMIN.password);
    await expect(verifyPassword(ADMIN.password, account!.password)).resolves.toBe(true);
    expect(authStore.session).toEqual([]);
    expect(logs).toContainEqual(
      expect.objectContaining({ level: 'info', message: 'default admin created' }),
    );
    expect(JSON.stringify(logs)).not.toContain(ADMIN.password);
  });

  it('the reserved name "admin" is allowed for it (players may not sign up with it)', async () => {
    await ensureDefaultAdmin();
    const app = createApp();

    const signUp = await request(app)
      .post('/api/auth/sign-up/email')
      .send({ username: 'admin2', email: 'other@example.com', password: 'password123' });

    expect(signUp.status).toBe(400); // reserved for players
    expect(storedUsers().map((user) => user.username)).toEqual(['admin']);
  });

  it('it signs in like anyone, at /api/auth, and may use /admin', async () => {
    await ensureDefaultAdmin();
    const app = createApp();

    const signIn = await request(app)
      .post('/api/auth/sign-in/username')
      .send({ username: ADMIN.username, password: ADMIN.password });
    expect(signIn.status).toBe(200);
    const cookie = ([] as string[])
      .concat(signIn.headers['set-cookie'] ?? [])
      .map((value) => value.split(';')[0])
      .join('; ');

    const session = await request(app).get('/admin/session').set('Cookie', cookie);
    expect(session.body).toEqual({ username: 'admin', role: 'admin' });
  });

  it('already there → "exists": nothing created or changed (a changed password is kept)', async () => {
    await ensureDefaultAdmin();
    const account = authStore.account[0] as { password: string };
    account.password = 'a-hash-set-later';

    await expect(ensureDefaultAdmin()).resolves.toBe('exists');

    expect(storedUsers()).toHaveLength(1);
    expect(authStore.account).toHaveLength(1);
    expect(account.password).toBe('a-hash-set-later');
  });

  it.each([
    ['the username', () => createAccount('admin', 'someone@example.com')],
    ['the email', () => createAccount('someone', 'admin@example.com')],
    ['both', () => createTestPlayer('admin')],
  ])(
    'a player has %s → nothing created, never promoted; an error is logged',
    async (_case, make) => {
      await make();

      await expect(ensureDefaultAdmin()).resolves.toBe('taken-by-player');

      expect(storedUsers()).toHaveLength(1);
      expect(storedUsers()[0]!.role).toBe('user');
      expect(logs).toContainEqual(
        expect.objectContaining({
          level: 'error',
          message: expect.stringContaining('default admin not created'),
          data: expect.objectContaining({ adminUsername: 'admin' }),
        }),
      );
    },
  );

  it('the username is an admin but a player has the email → not "exists"', async () => {
    await createAccount('admin', 'boss@example.com', 'admin');
    await createAccount('someone', 'admin@example.com');

    await expect(ensureDefaultAdmin()).resolves.toBe('taken-by-player');
  });

  it('another server created it at the same moment → "exists", the start goes on', async () => {
    const context = await testAuth.$context;
    const createUser = context.internalAdapter.createUser.bind(context.internalAdapter);
    jest
      .spyOn(context.internalAdapter, 'createUser')
      .mockImplementationOnce(async (...args: Parameters<typeof createUser>) => {
        // The other server's insert lands first; ours is then refused by the unique index.
        await createUser(...args);
        throw new Error('duplicate key value violates unique constraint "users_username_unique"');
      });

    await expect(ensureDefaultAdmin()).resolves.toBe('exists');

    expect(storedUsers()).toHaveLength(1);
    expect(storedUsers()[0]!.role).toBe('admin');
  });

  it('creating fails and no admin is there → the error stops the start', async () => {
    const context = await testAuth.$context;
    jest
      .spyOn(context.internalAdapter, 'createUser')
      .mockRejectedValueOnce(new Error('lost connection'));

    await expect(ensureDefaultAdmin()).rejects.toThrow('lost connection');
    expect(storedUsers()).toEqual([]);
  });

  it('creating fails because a player took the name meanwhile → the error stops the start', async () => {
    const context = await testAuth.$context;
    jest.spyOn(context.internalAdapter, 'createUser').mockImplementationOnce(async () => {
      await createAccount('admin', 'someone@example.com'); // a player signed up first
      throw new Error('duplicate key value violates unique constraint "users_username_unique"');
    });

    await expect(ensureDefaultAdmin()).rejects.toThrow('duplicate key');
  });

  it('saving the password fails → the user is removed (the next start tries again)', async () => {
    const context = await testAuth.$context;
    jest
      .spyOn(context.internalAdapter, 'linkAccount')
      .mockRejectedValueOnce(new Error('lost connection'));

    await expect(ensureDefaultAdmin()).rejects.toThrow('lost connection');
    expect(storedUsers()).toEqual([]);

    await expect(ensureDefaultAdmin()).resolves.toBe('created');
  });
});

describe('ensureDefaultAdmin with invalid settings', () => {
  afterEach(() => {
    jest.resetModules();
  });

  /** A fresh copy of the service with these settings (the rest as in the tests). */
  async function runWith(settings: Record<string, string>): Promise<string> {
    const { env } = await import('../../../src/config/env.js');
    jest.resetModules();
    jest.unstable_mockModule('../../../src/config/env.js', () => ({
      env: { ...env, ...settings },
    }));
    const fresh = await import('../../../src/services/default-admin.service.js');
    try {
      await fresh.ensureDefaultAdmin();
    } catch (error) {
      return (error as Error).message;
    }
    throw new Error('expected ensureDefaultAdmin to throw');
  }

  it('stops the start naming each bad setting, never its value', async () => {
    const message = await runWith({
      ADMIN_USERNAME: 'has space',
      ADMIN_EMAIL: 'not-an-email',
      ADMIN_PASSWORD: 'short7!',
    });

    expect(message).toContain('Invalid default admin settings');
    expect(message).toContain('ADMIN_USERNAME');
    expect(message).toContain('ADMIN_EMAIL');
    expect(message).toContain('ADMIN_PASSWORD');
    for (const value of ['has space', 'not-an-email', 'short7!']) {
      expect(message).not.toContain(value);
    }
  });

  it('a password over 72 bytes is refused (bcrypt would ignore the rest)', async () => {
    expect(await runWith({ ADMIN_PASSWORD: 'x'.repeat(73) })).toContain('ADMIN_PASSWORD');
  });
});
