/**
 * The users, refresh-token and admin repositories against a real Postgres (PGlite, #119): every
 * query, the unique constraints, expiry and one-time token renewal.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { postgresAdminUsersRepository as admins } from '../../src/repositories/admin-users.repository.js';
import { postgresRefreshTokensRepository as tokens } from '../../src/repositories/refresh-tokens.repository.js';
import { postgresUsersRepository as users } from '../../src/repositories/users.repository.js';
import { useTestDatabase, type TestDatabase } from '../support/test-database.js';

let database: TestDatabase;

beforeAll(async () => {
  database = await useTestDatabase();
}, 60_000);
beforeEach(async () => {
  await database.empty();
});
afterAll(async () => {
  await database.close();
});

const alice = { username: 'alice', email: 'alice@example.com', passwordHash: 'hash-a' };
const HOUR = 3_600_000;

describe('users', () => {
  it('creates an account with an id and timestamps', async () => {
    const user = await users.createUser(alice);
    expect(user).toMatchObject({
      username: 'alice',
      email: 'alice@example.com',
      passwordHash: 'hash-a',
    });
    expect(user.id).toMatch(/^[0-9a-f-]{36}$/);
    expect(user.createdAt).toBeInstanceOf(Date);
    expect(user.updatedAt).toBeInstanceOf(Date);
  });

  it('finds by id, username, email, and login (either)', async () => {
    const user = await users.createUser(alice);
    await users.createUser({ username: 'bob', email: 'bob@example.com', passwordHash: 'h' });

    expect((await users.findUserById(user.id))?.username).toBe('alice');
    expect((await users.findUserByUsername('alice'))?.id).toBe(user.id);
    expect((await users.findUserByEmail('alice@example.com'))?.id).toBe(user.id);
    expect((await users.findUserByLogin('alice'))?.id).toBe(user.id);
    expect((await users.findUserByLogin('alice@example.com'))?.id).toBe(user.id);
  });

  it('nobody found → undefined', async () => {
    expect(await users.findUserById('00000000-0000-0000-0000-000000000000')).toBeUndefined();
    expect(await users.findUserByUsername('nobody')).toBeUndefined();
    expect(await users.findUserByEmail('nobody@example.com')).toBeUndefined();
    expect(await users.findUserByLogin('nobody')).toBeUndefined();
  });

  it('a taken username → 409 USERNAME_TAKEN (decided by the database)', async () => {
    await users.createUser(alice);
    await expect(users.createUser({ ...alice, email: 'other@example.com' })).rejects.toMatchObject({
      statusCode: 409,
      code: 'USERNAME_TAKEN',
    });
  });

  it('a registered email → 409 EMAIL_TAKEN', async () => {
    await users.createUser(alice);
    await expect(users.createUser({ ...alice, username: 'alice2' })).rejects.toMatchObject({
      statusCode: 409,
      code: 'EMAIL_TAKEN',
    });
  });

  it('two sign-ups with the same name at the same moment: exactly one wins', async () => {
    const results = await Promise.allSettled([
      users.createUser(alice),
      users.createUser({ ...alice, email: 'second@example.com' }),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
  });

  it('any other database error is passed on unchanged', async () => {
    await expect(
      // A missing username (password_hash may be empty since #130, so it no longer fails there).
      users.createUser({ username: null as never, email: 'x@example.com', passwordHash: 'h' }),
    ).rejects.not.toMatchObject({ statusCode: 409 });
  });
});

describe('refresh tokens', () => {
  async function login(tokenId = 't1', expiresIn = HOUR) {
    const user = await users.createUser(alice);
    const key = { userId: user.id, tokenId };
    await tokens.insert(key, new Date(Date.now() + expiresIn));
    return { user, key };
  }

  it('renews a live login: new id and expiry, returns the username, once', async () => {
    const { key } = await login();
    const renewal = {
      newTokenId: 't2',
      now: new Date(),
      expiresAt: new Date(Date.now() + 2 * HOUR),
    };

    expect(await tokens.renew(key, renewal)).toBe('alice');
    // The old id is gone: renewing it again fails (a stolen or replayed token).
    expect(await tokens.renew(key, { ...renewal, newTokenId: 't3' })).toBeUndefined();
    const rows = await database.query<{ token_id: string }>('select token_id from refresh_tokens');
    expect(rows).toEqual([{ token_id: 't2' }]);
  });

  it('two renewals at the same moment: only one succeeds', async () => {
    const { key } = await login();
    const now = new Date();
    const expiresAt = new Date(Date.now() + HOUR);
    const results = await Promise.all([
      tokens.renew(key, { newTokenId: 'a', now, expiresAt }),
      tokens.renew(key, { newTokenId: 'b', now, expiresAt }),
    ]);
    expect(results.filter(Boolean)).toEqual(['alice']);
  });

  it('an expired login, or an unknown one, is not renewed', async () => {
    const { key } = await login('old', -1000);
    const renewal = { newTokenId: 'n', now: new Date(), expiresAt: new Date(Date.now() + HOUR) };
    expect(await tokens.renew(key, renewal)).toBeUndefined();
    expect(await tokens.renew({ ...key, tokenId: 'nope' }, renewal)).toBeUndefined();
  });

  it('remove: true once, then false', async () => {
    const { key } = await login();
    expect(await tokens.remove(key)).toBe(true);
    expect(await tokens.remove(key)).toBe(false);
  });

  it('removes only this user’s expired logins', async () => {
    const { user } = await login('live', HOUR);
    await tokens.insert({ userId: user.id, tokenId: 'expired' }, new Date(Date.now() - HOUR));
    const bob = await users.createUser({
      username: 'bob',
      email: 'bob@example.com',
      passwordHash: 'h',
    });
    await tokens.insert({ userId: bob.id, tokenId: 'bob-expired' }, new Date(Date.now() - HOUR));

    await tokens.removeExpiredTokens(user.id, new Date());

    const rows = await database.query<{ token_id: string }>(
      'select token_id from refresh_tokens order by token_id',
    );
    expect(rows.map((r) => r.token_id)).toEqual(['bob-expired', 'live']);
  });

  it('deleting an account deletes its logins', async () => {
    const { user } = await login();
    await database.query('delete from users where id = $1', [user.id]);
    expect(await database.query('select * from refresh_tokens')).toEqual([]);
  });
});

describe('admin accounts', () => {
  const admin = { username: 'root', email: 'root@example.com', passwordHash: 'h' };

  it('creates and finds by id, username or email', async () => {
    await admins.createAdmin(admin);
    const found = await admins.findAdminByLogin('root');
    expect(found).toMatchObject(admin);
    expect(await admins.findAdminByLogin('root@example.com')).toMatchObject({ id: found!.id });
    expect(await admins.findAdminById(found!.id)).toMatchObject(admin);
  });

  it('unknown → undefined; a duplicate is refused', async () => {
    expect(await admins.findAdminByLogin('nobody')).toBeUndefined();
    expect(await admins.findAdminById('00000000-0000-0000-0000-000000000000')).toBeUndefined();
    await admins.createAdmin(admin);
    await expect(admins.createAdmin(admin)).rejects.toThrow();
  });
});
