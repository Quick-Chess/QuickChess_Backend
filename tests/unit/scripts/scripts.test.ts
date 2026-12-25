/**
 * The command-line scripts (#120): the nightly test-database cleanup. (The admin script is gone
 * since #133: the server creates the default admin; the one-off deletion after #131 since #161.)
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
