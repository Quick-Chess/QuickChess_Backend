import { readFileSync } from 'node:fs';
import { describe, expect, it } from '@jest/globals';
import {
  CLEANUP_STEPS,
  RETENTION_DAYS,
  TEST_DATABASE_ROLE,
  cleanTestDatabase,
  type SqlClient,
} from '../../../src/db/test-db-cleanup.js';

const CUTOFF = new Date('2026-12-09T18:30:00.000Z');

/**
 * A fake pg client: records every statement, answers the role query with `role`, and each
 * delete with `deletedRows[table]` rows. `failOn`: a statement containing it throws.
 */
function fakeClient({
  role = TEST_DATABASE_ROLE,
  deletedRows = {},
  failOn,
}: { role?: string; deletedRows?: Record<string, number>; failOn?: string } = {}) {
  const statements: string[] = [];
  const client: SqlClient = {
    query: (sql) => {
      statements.push(sql);
      if (failOn && sql.includes(failOn)) return Promise.reject(new Error(`failed: ${sql}`));
      if (sql.startsWith('select current_user')) {
        return Promise.resolve({ rows: [{ role, cutoff: CUTOFF }] as never[], rowCount: 1 });
      }
      const table = /^delete from (\w+)/.exec(sql)?.[1];
      return Promise.resolve({ rows: [], rowCount: table ? (deletedRows[table] ?? 0) : null });
    },
  };
  return { client, statements };
}

const deletes = (statements: string[]) => statements.filter((sql) => sql.startsWith('delete'));

describe('cleanTestDatabase', () => {
  it('deletes in one transaction: games, users, expired logins, logs; then commits', async () => {
    const { client, statements } = fakeClient({
      deletedRows: { games: 4, users: 2, refresh_tokens: 1, logs: 0 },
    });

    const result = await cleanTestDatabase(client, { dryRun: false });

    expect(result).toEqual({
      deleted: { games: 4, users: 2, refresh_tokens: 1, logs: 0 },
      olderThan: CUTOFF.toISOString(),
      dryRun: false,
    });
    expect(statements[0]).toBe('begin');
    expect(statements.at(-1)).toBe('commit');
    expect(deletes(statements).map((sql) => sql.split(' ')[2])).toEqual([
      'games',
      'users',
      'refresh_tokens',
      'logs',
    ]);
  });

  it('cuts off at 7 days by the database clock (now()), the same for every table', async () => {
    const { client, statements } = fakeClient();

    await cleanTestDatabase(client, { dryRun: false });

    expect(RETENTION_DAYS).toBe(7);
    const sevenDays = "now() - interval '7 days'";
    expect(statements[1]).toContain(sevenDays);
    expect(deletes(statements)).toEqual([
      `delete from games where ended_at < ${sevenDays}`,
      `delete from users where created_at < ${sevenDays}`,
      'delete from refresh_tokens where expires_at < now()',
      `delete from logs where logged_at < ${sevenDays}`,
    ]);
  });

  it('deletes old accounts of every kind, the end-to-end test accounts included (#117)', () => {
    const users = CLEANUP_STEPS.find((step) => step.table === 'users')!;
    expect(users.where).not.toContain('username');
  });

  it('admins go like other accounts (#133): the server creates the default admin again', () => {
    const users = CLEANUP_STEPS.find((step) => step.table === 'users')!;
    expect(users.where).not.toContain('role');
  });

  it('dry run: the same deletes, then rolls back (exact counts, nothing changed)', async () => {
    const { client, statements } = fakeClient({ deletedRows: { games: 3 } });

    const result = await cleanTestDatabase(client, { dryRun: true });

    expect(result.dryRun).toBe(true);
    expect(result.deleted.games).toBe(3);
    expect(deletes(statements)).toHaveLength(CLEANUP_STEPS.length);
    expect(statements.at(-1)).toBe('rollback');
    expect(statements).not.toContain('commit');
  });

  it.each(['neondb_owner', 'postgres', ''])(
    'connected as %j (not the test role) → refuses, deletes nothing, rolls back',
    async (role) => {
      const { client, statements } = fakeClient({ role });

      await expect(cleanTestDatabase(client, { dryRun: false })).rejects.toThrow(
        'nothing was deleted',
      );
      expect(deletes(statements)).toEqual([]);
      expect(statements.at(-1)).toBe('rollback');
      expect(statements).not.toContain('commit');
    },
  );

  it('a failing delete → rolls everything back and reports that error', async () => {
    const { client, statements } = fakeClient({ failOn: 'delete from users' });

    await expect(cleanTestDatabase(client, { dryRun: false })).rejects.toThrow(
      'failed: delete from users',
    );
    expect(statements.at(-1)).toBe('rollback');
    expect(statements).not.toContain('commit');
  });

  it('a rollback that fails too → still reports the FIRST error (the one that matters)', async () => {
    const { client } = fakeClient({ failOn: 'delete from games' });
    const query = client.query.bind(client);
    client.query = (sql) =>
      sql === 'rollback' ? Promise.reject(new Error('connection lost')) : query(sql);

    await expect(cleanTestDatabase(client, { dryRun: false })).rejects.toThrow(
      'failed: delete from games',
    );
  });
});

describe('the cleanup can only reach the test database', () => {
  const sources = ['src/db/test-db-cleanup.ts', 'src/scripts/db-cleanup-test.ts'].map((file) =>
    readFileSync(file, 'utf8'),
  );

  it.each([
    ['config/env', 'the server settings (DATABASE_URL)'],
    ['db/client', "the server's connection pool"],
    ['process.env', 'any environment variable'],
  ])('never uses %s (%s)', (needle) => {
    for (const source of sources) {
      // Comments may mention them; code may not.
      const code = source.replace(/\/\*[\s\S]*?\*\/|\/\/.*$/gm, '');
      expect(code).not.toContain(needle);
    }
  });

  it('the script connects with the committed test URL', () => {
    expect(sources[1]).toContain('connectionString: TEST_DB_CONNECTION_URL');
  });
});
