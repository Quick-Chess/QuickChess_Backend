/**
 * The admin repository against a real Postgres (PGlite, #119). Players' accounts and sessions are
 * better-auth's since GitHub issue #131: tested through it in better-auth.test.ts.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { postgresAdminUsersRepository as admins } from '../../src/repositories/admin-users.repository.js';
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
