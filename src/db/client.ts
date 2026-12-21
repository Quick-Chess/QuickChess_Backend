/**
 * The database connection: a `pg` connection pool, and Drizzle on top of it.
 *
 *   pool → keeps a few TCP connections to Postgres open and lends one to each query, so queries
 *          don't pay for opening a connection (TLS + login, ~50–200 ms to Neon). How many, and for
 *          how long, depends on the database (POOL_SETTINGS below).
 *   db   → Drizzle: builds the SQL from the schema in ./schema and runs it through the pool
 *
 * Only the repositories use getDb(). This is the only file that knows the driver is `pg`.
 *
 * Creating the pool doesn't connect: the first query does. (Tests never use the pool: most use
 * in-memory repositories, see tests/setup-repositories.ts; the repositories' own tests use an
 * in-process Postgres, tests/support/test-database.ts.)
 */
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { env, type DatabaseTarget } from '../config/env.js';
import { logger } from '../lib/logger/index.js';
import * as schema from './schema/index.js';

const dbLogger = logger.child({ service: 'db' });

interface PoolSettings {
  /** The most connections open at once. */
  max: number;
  /** Close a connection unused for this long (Neon may also close idle ones; the pool reopens). */
  idleTimeoutMillis: number;
}

/**
 * configured (production): up to 10 connections (pg's default), closed after 30 s unused.
 * test: the shared test database, used by many contributors' computers at once, where the role
 *   may hold at most 10 connections in total and Neon bills compute time while any connection is
 *   open. At most 3 per computer, closed after 10 s unused, so Neon can scale to zero soon after
 *   you stop.
 */
export const POOL_SETTINGS: Readonly<Record<DatabaseTarget, PoolSettings>> = Object.freeze({
  configured: { max: 10, idleTimeoutMillis: 30_000 },
  test: { max: 3, idleTimeoutMillis: 10_000 },
});

const pool = new pg.Pool({
  connectionString: env.databaseUrl,
  ...POOL_SETTINGS[env.databaseTarget],
  // An unreachable database fails a request after 10 s instead of hanging it forever.
  connectionTimeoutMillis: 10_000,
});

// An idle connection can be closed from the other side (Neon scaling to zero, a network
// blip). Without this listener that error would crash the process; the pool simply drops
// the connection and opens a new one for the next query.
pool.on('error', (error) => {
  dbLogger.warn('idle database connection closed', { err: error });
});

// casing: whiteUserId in TypeScript = white_user_id in SQL (same as drizzle.config.ts).
const db = drizzle({ client: pool, schema, casing: 'snake_case' });

export type Database = NodePgDatabase<typeof schema>;

let current: Database = db;

/** Drizzle, for repositories. */
export function getDb(): Database {
  return current;
}

/**
 * Tests only: run the repositories against another database, an in-process Postgres (PGlite,
 * tests/support/test-database.ts, #119). `undefined` goes back to the real one.
 */
export function useDatabaseForTests(replacement: Database | undefined): void {
  current = replacement ?? db;
}

/**
 * Run `select 1`. Throws if the database can't be reached, or, with `timeoutMs`, doesn't
 * answer in time. Without it the pool's own 10 s connection limit applies.
 */
export async function checkDatabaseConnection(timeoutMs?: number): Promise<void> {
  // pool.query borrows a connection and gives it back afterwards, also when the query fails.
  const check = pool.query('select 1').then(() => undefined);
  if (timeoutMs === undefined) return check;

  // A late answer is ignored; the check above still finishes and returns its connection.
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`database did not answer within ${timeoutMs} ms`)),
      timeoutMs,
    );
  });
  try {
    await Promise.race([check, timeout]);
  } finally {
    clearTimeout(timer);
  }
}

/** Close every connection (at shutdown). */
export async function closeDatabase(): Promise<void> {
  await pool.end();
  dbLogger.info('database connections closed');
}
