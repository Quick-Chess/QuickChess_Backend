/**
 * The one-off deletion after #131's deploy (src/db/pre-better-auth-data.ts) against a real
 * Postgres (PGlite, every migration applied): accounts made by the old sign-up (no `accounts`
 * row) and their saved games go; better-auth accounts, admins, logs and snapshots stay.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, it } from '@jest/globals';
import { getDb } from '../../src/db/client.js';
import { deletePreBetterAuthData } from '../../src/db/pre-better-auth-data.js';
import { adminUsers, games, moves, users } from '../../src/db/schema/index.js';
import { finishedGame, moveRows } from '../support/db-rows.js';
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

const count = async (table: string) =>
  (await database.query<{ n: number }>(`select count(*)::int as n from ${table}`))[0]!.n;

/** An account as the old /auth/signup made it: the password only in users.password_hash. */
async function insertOldAccount(name: string) {
  const [user] = await getDb()
    .insert(users)
    .values({ username: name, email: `${name}@example.com`, passwordHash: '$2b$12$old' })
    .returning();
  return { id: user!.id, name };
}

/** An account as better-auth makes it: a `credential` row in `accounts`. */
async function insertBetterAuthAccount(name: string) {
  const [user] = await getDb()
    .insert(users)
    .values({ username: name, email: `${name}@example.com`, name })
    .returning();
  await database.query(
    `insert into accounts (account_id, provider_id, user_id, password) values ($1::text, 'credential', $1::uuid, '$2b$12$new')`,
    [user!.id],
  );
  return { id: user!.id, name };
}

/** Old and new accounts, their games (one shared), a bot game, an admin, a session and a log. */
async function seed() {
  const old = await insertOldAccount('olduser');
  const alice = await insertBetterAuthAccount('alice');
  const bob = await insertBetterAuthAccount('bob');
  const oldVsAlice = finishedGame(old, alice);
  const aliceVsBob = finishedGame(alice, bob);
  const oldVsBot = finishedGame(old, { id: null, name: 'Stockfish' });
  await getDb().insert(games).values([oldVsAlice, aliceVsBob, oldVsBot]);
  await getDb()
    .insert(moves)
    .values([...moveRows(oldVsAlice.id, 2), ...moveRows(aliceVsBob.id, 2)]);
  await getDb()
    .insert(adminUsers)
    .values({ username: 'root', email: 'root@example.com', passwordHash: 'h' });
  await database.query(
    `insert into sessions (token, expires_at, user_id) values ('t-alice', now() + interval '1 day', $1)`,
    [alice.id],
  );
  await database.query(
    `insert into logs (details, logged_at) values ('{"level":"info","message":"kept"}', now())`,
  );
  return { old, alice, bob, aliceVsBob };
}

describe('deletePreBetterAuthData', () => {
  it('deletes the old accounts and every game they played (moves too); nothing else', async () => {
    const { alice, bob, aliceVsBob } = await seed();

    const result = await deletePreBetterAuthData(database.sqlClient, { dryRun: false });

    expect(result).toEqual({ deleted: { games: 2, users: 1 }, dryRun: false });
    const left = await database.query<{ username: string }>(
      'select username from users order by username',
    );
    expect(left.map((row) => row.username)).toEqual([alice.name, bob.name]);
    const gamesLeft = await database.query<{ id: string }>('select id from games');
    expect(gamesLeft).toEqual([{ id: aliceVsBob.id }]);
    expect(await count('moves')).toBe(2); // only the remaining game's
    // Never touched: admins, better-auth's own rows, logs.
    expect(await count('admin_users')).toBe(1);
    expect(await count('accounts')).toBe(2);
    expect(await count('sessions')).toBe(1);
    expect(await count('logs')).toBe(1);
  });

  it('a dry run reports the same counts and changes nothing', async () => {
    await seed();

    const result = await deletePreBetterAuthData(database.sqlClient, { dryRun: true });

    expect(result).toEqual({ deleted: { games: 2, users: 1 }, dryRun: true });
    expect(await count('users')).toBe(3);
    expect(await count('games')).toBe(3);
  });

  it('a second run deletes nothing (safe to run late or twice)', async () => {
    await seed();
    await deletePreBetterAuthData(database.sqlClient, { dryRun: false });

    const again = await deletePreBetterAuthData(database.sqlClient, { dryRun: false });

    expect(again.deleted).toEqual({ games: 0, users: 0 });
    expect(await count('users')).toBe(2);
  });

  it('all or nothing: a failing step rolls back the earlier ones', async () => {
    await seed();
    const failing = {
      query: async <Row extends object>(text: string) => {
        if (text.startsWith('delete from users')) throw new Error('lost connection');
        return database.sqlClient.query<Row>(text);
      },
    };

    await expect(deletePreBetterAuthData(failing, { dryRun: false })).rejects.toThrow(
      'lost connection',
    );

    expect(await count('games')).toBe(3);
    expect(await count('users')).toBe(3);
  });
});
