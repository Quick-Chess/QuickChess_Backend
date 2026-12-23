/**
 * The command-line scripts (#120): the nightly test-database cleanup and the one-off deletion
 * after #131. (The admin script is gone since #133: the server creates the default admin.)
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

// The real settings, read once before any test replaces the module.
const { env: realEnv } = await import('../../../src/config/env.js');

describe('db:delete-pre-better-auth-data (GitHub issue #131, one-off)', () => {
  async function run(
    args: string[],
    {
      target = 'configured',
      remove,
    }: { target?: 'configured' | 'test'; remove?: () => Promise<unknown> } = {},
  ) {
    const client = { connect: jest.fn(async () => {}), end: jest.fn(async () => {}) };
    const Client = jest.fn((_options: unknown) => client);
    const deletePreBetterAuthData = jest.fn<
      (client: unknown, options: unknown) => Promise<unknown>
    >(remove ?? (async () => ({ deleted: { games: 3, users: 2 }, dryRun: false })));
    jest.unstable_mockModule('../../../src/config/env.js', () => ({
      env: { ...realEnv, databaseTarget: target, databaseUrl: 'postgresql://prod@example.com/db' },
    }));
    jest.unstable_mockModule('pg', () => ({ default: { Client } }));
    jest.unstable_mockModule('../../../src/db/pre-better-auth-data.js', () => ({
      deletePreBetterAuthData,
    }));
    jest.unstable_mockModule('../../../src/lib/logger/index.js', () => ({ logger: fakeLogger }));
    process.argv = ['node', 'delete-pre-better-auth-data.ts', ...args];
    await import('../../../src/scripts/delete-pre-better-auth-data.js');
    return { Client, client, deletePreBetterAuthData };
  }

  it("connects to the server's own database, deletes, logs the counts and closes", async () => {
    const { Client, client, deletePreBetterAuthData } = await run([]);

    expect(Client).toHaveBeenCalledWith(
      expect.objectContaining({ connectionString: 'postgresql://prod@example.com/db' }),
    );
    expect(deletePreBetterAuthData).toHaveBeenCalledWith(client, { dryRun: false });
    expect(logged).toEqual([
      expect.objectContaining({
        level: 'info',
        message: 'old accounts and their games deleted',
        data: { deleted: { games: 3, users: 2 }, dryRun: false },
      }),
    ]);
    expect(client.end).toHaveBeenCalled();
    expect(process.exitCode).toBeUndefined();
  });

  it('--dry-run is passed on and logged as one', async () => {
    const { deletePreBetterAuthData } = await run(['--dry-run'], {
      remove: async () => ({ deleted: { games: 3, users: 2 }, dryRun: true }),
    });

    expect(deletePreBetterAuthData).toHaveBeenCalledWith(expect.anything(), { dryRun: true });
    expect(logged[0]).toMatchObject({ message: 'old accounts: dry run, nothing deleted' });
  });

  it('refuses the shared test database: no connection, exit code 1', async () => {
    const { Client, deletePreBetterAuthData } = await run([], { target: 'test' });

    expect(Client).not.toHaveBeenCalled();
    expect(deletePreBetterAuthData).not.toHaveBeenCalled();
    expect(logged[0]).toMatchObject({ level: 'error' });
    expect(process.exitCode).toBe(1);
  });

  it('a failure is logged, the connection closed, exit code 1', async () => {
    const { client } = await run([], {
      remove: async () => {
        throw new Error('lost connection');
      },
    });

    expect(logged[0]).toMatchObject({
      level: 'error',
      message: 'deleting the old accounts failed',
    });
    expect(client.end).toHaveBeenCalled();
    expect(process.exitCode).toBe(1);
  });
});
