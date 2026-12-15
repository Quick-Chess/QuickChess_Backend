/**
 * The database connection: a `pg` connection pool, and Drizzle on top of it.
 *
 *   pool → keeps a few TCP connections to Postgres open and lends one to each query, so queries
 *          don't pay for opening a connection (TLS + login, ~50–200 ms to Neon)
 *   db   → Drizzle: builds the SQL from the schema in ./schema and runs it through the pool
 *
 * Only the repositories use getDb(). This is the only file that knows the driver is `pg`.
 *
 * Creating the pool doesn't connect: the first query does. (Tests never query: they use
 * in-memory repositories, see tests/setup-repositories.ts.)
 */
import { drizzle, type NodePgDatabase } from 'drizzle-orm/node-postgres';
import pg from 'pg';
import { env } from '../config/env.js';
import { logger } from '../lib/logger/index.js';
import { DATABASE_ENVIRONMENT_SETTING } from './environment.js';
import * as schema from './schema/index.js';

const dbLogger = logger.child({ service: 'db' });

export type Database = NodePgDatabase<typeof schema>;

interface PoolSize {
  max: number;
  idleTimeoutMillis: number;
}

/**
 * production (EC2): up to 10 connections (pg's default), closed after 30 s unused.
 * development: a developer's computer on the shared test database, where Neon bills compute
 * time. At most 3 connections, closed after 10 s unused, so nothing stays open once you stop.
 */
const POOL_SIZES: Record<typeof env.APP_ENV, PoolSize> = {
  production: { max: 10, idleTimeoutMillis: 30_000 },
  development: { max: 3, idleTimeoutMillis: 10_000 },
};

function createPool(connectionString: string, size: PoolSize): pg.Pool {
  const newPool = new pg.Pool({
    connectionString,
    ...size,
    // An unreachable database fails a request after 10 s instead of hanging it forever.
    connectionTimeoutMillis: 10_000,
  });
  // An idle connection can be closed from the other side (Neon scaling to zero, a network
  // blip). Without this listener that error would crash the process; the pool simply drops
  // the connection and opens a new one for the next query.
  newPool.on('error', (error) => {
    dbLogger.warn('idle database connection closed', { err: error });
  });
  return newPool;
}

/** The database's environment tag (see environment.ts), or null when it has none. */
async function queryEnvironmentTag(target: pg.Pool): Promise<string | null> {
  const result = await target.query<{ tag: string | null }>(
    `select current_setting('${DATABASE_ENVIRONMENT_SETTING}', true) as tag`,
  );
  return result.rows[0]?.tag || null; // '' counts as no tag
}

const pool = createPool(env.DATABASE_URL, POOL_SIZES[env.APP_ENV]);

// casing: whiteUserId in TypeScript = white_user_id in SQL (same as drizzle.config.ts).
const db = drizzle({ client: pool, schema, casing: 'snake_case' });

/** Drizzle, for repositories. */
export function getDb(): Database {
  return db;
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

/** The DATABASE_URL database's environment tag (see environment.ts), or null when it has none. */
export function readDatabaseEnvironment(): Promise<string | null> {
  return queryEnvironmentTag(pool);
}

/**
 * A separate connection to another database, for scripts (the test-data cleanup opens
 * TEST_DATABASE_URL with it). Close it when done.
 */
export function openDatabase(connectionString: string): {
  db: Database;
  readEnvironment: () => Promise<string | null>;
  close: () => Promise<void>;
} {
  const otherPool = createPool(connectionString, { max: 1, idleTimeoutMillis: 10_000 });
  return {
    db: drizzle({ client: otherPool, schema, casing: 'snake_case' }),
    readEnvironment: () => queryEnvironmentTag(otherPool),
    close: () => otherPool.end(),
  };
}

/** Close every connection (at shutdown). */
export async function closeDatabase(): Promise<void> {
  await pool.end();
  dbLogger.info('database connections closed');
}
