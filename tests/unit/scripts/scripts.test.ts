/**
 * The command-line scripts (#120): the nightly test-database cleanup and creating an admin.
 * Each run imports a fresh copy (they do their work when loaded) with their database and logger
 * replaced, and checks what they did, what they logged and their exit code.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';

const logged: { level: string; message: string; data?: unknown }[] = [];
const fakeLogger = {
  info: (message: string, data?: unknown) => logged.push({ level: 'info', message, data }),
  error: (message: string, data?: unknown) => logged.push({ level: 'error', message, data }),
  warn: () => {},
  fatal: () => {},
  child: () => fakeLogger,
};

const argv = process.argv;
beforeEach(() => {
  jest.resetModules();
  logged.length = 0;
  process.exitCode = undefined;
});
afterEach(() => {
  process.argv = argv;
  process.exitCode = undefined;
  delete process.env.ADMIN_PASSWORD;
});

describe('db:cleanup-test', () => {
  async function run(
    args: string[],
    { clean, end }: { clean?: () => Promise<unknown>; end?: () => Promise<void> } = {},
  ) {
    const client = {
      connect: jest.fn(async () => {}),
      end: jest.fn(end ?? (async () => {})),
    };
    const Client = jest.fn((_options: unknown) => client);
    const cleanTestDatabase = jest.fn<(client: unknown, options: unknown) => Promise<unknown>>(
      clean ??
        (async () => ({
          deleted: { games: 1, users: 2, refresh_tokens: 0, logs: 0 },
          olderThan: 'x',
          dryRun: false,
        })),
    );
    jest.unstable_mockModule('pg', () => ({ default: { Client } }));
    jest.unstable_mockModule('../../../src/db/test-db-cleanup.js', () => ({ cleanTestDatabase }));
    jest.unstable_mockModule('../../../src/lib/logger/index.js', () => ({ logger: fakeLogger }));
    process.argv = ['node', 'db-cleanup-test.ts', ...args];
    await import('../../../src/scripts/db-cleanup-test.js');
    return { Client, client, cleanTestDatabase };
  }

  it('connects to the committed test database only, cleans, logs, and closes', async () => {
    const { TEST_DB_CONNECTION_URL } = await import('../../../src/db/test_db.config.js');
    const { Client, client, cleanTestDatabase } = await run([]);
    expect(Client).toHaveBeenCalledWith(
      expect.objectContaining({
        connectionString: TEST_DB_CONNECTION_URL,
        connectionTimeoutMillis: 30_000,
      }),
    );
    expect(cleanTestDatabase).toHaveBeenCalledWith(client, { dryRun: false });
    expect(logged).toEqual([
      expect.objectContaining({ level: 'info', message: 'test database cleaned' }),
    ]);
    expect(client.end).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBeUndefined();
  });

  it('--dry-run: counts only, and says so', async () => {
    const { cleanTestDatabase, client } = await run(['--dry-run']);
    expect(cleanTestDatabase).toHaveBeenCalledWith(client, { dryRun: true });
    expect(logged[0]?.message).toBe('test database cleanup: dry run, nothing deleted');
  });

  it('a failure is logged, exits with 1, and still closes; a failing close is ignored', async () => {
    const { client } = await run([], {
      clean: async () => {
        throw new Error('refused: not the test role');
      },
      end: async () => {
        throw new Error('already closed');
      },
    });
    expect(logged).toEqual([
      expect.objectContaining({ level: 'error', message: 'test database cleanup failed' }),
    ]);
    expect(process.exitCode).toBe(1);
    expect(client.end).toHaveBeenCalledTimes(1);
  });
});

describe('create-admin', () => {
  async function run(
    args: string[],
    password: string | undefined,
    createAdmin = jest.fn(async (_admin: unknown) => {}),
  ) {
    const closeDatabase = jest.fn(async () => {});
    jest.unstable_mockModule('../../../src/db/client.js', () => ({ closeDatabase }));
    jest.unstable_mockModule('../../../src/services/admin-auth.service.js', () => ({
      createAdmin,
    }));
    jest.unstable_mockModule('../../../src/lib/logger/index.js', () => ({ logger: fakeLogger }));
    process.argv = ['node', 'create-admin.ts', ...args];
    if (password !== undefined) process.env.ADMIN_PASSWORD = password;
    await import('../../../src/scripts/create-admin.js');
    return { createAdmin, closeDatabase };
  }

  it('creates the admin from the arguments and ADMIN_PASSWORD, logs only the name', async () => {
    const { createAdmin, closeDatabase } = await run(
      ['Root', 'Root@Example.com'],
      'a-long-password',
    );
    expect(createAdmin).toHaveBeenCalledWith({
      username: 'root',
      email: 'root@example.com',
      password: 'a-long-password',
    });
    expect(logged).toEqual([
      { level: 'info', message: 'admin created', data: { adminUsername: 'root' } },
    ]);
    expect(JSON.stringify(logged)).not.toContain('a-long-password');
    expect(closeDatabase).toHaveBeenCalledTimes(1);
    expect(process.exitCode).toBeUndefined();
  });

  it.each([
    ['no password', ['root', 'root@example.com'], undefined],
    ['a short password', ['root', 'root@example.com'], 'short'],
    ['a bad email', ['root', 'not-an-email'], 'a-long-password'],
    ['no arguments', [], 'a-long-password'],
  ])('%s → refused, exit 1, database closed', async (_case, args, password) => {
    const { createAdmin, closeDatabase } = await run(args, password);
    expect(createAdmin).not.toHaveBeenCalled();
    expect(logged[0]).toMatchObject({ level: 'error', message: 'could not create the admin' });
    expect(process.exitCode).toBe(1);
    expect(closeDatabase).toHaveBeenCalledTimes(1);
  });

  it('an admin that already exists → error, exit 1', async () => {
    await run(
      ['root', 'root@example.com'],
      'a-long-password',
      jest.fn(async () => {
        throw new Error('duplicate key');
      }),
    );
    expect(process.exitCode).toBe(1);
  });
});
