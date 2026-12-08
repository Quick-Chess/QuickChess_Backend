/**
 * The database connection: a `pg` connection pool, and Drizzle on top of it.
 *
 *   pool → keeps up to DB_POOL_MAX TCP connections to Postgres open and lends one to each
 *          query, so queries don't pay for opening a connection (TLS + login, ~50–200 ms to Neon)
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
import * as schema from './schema/index.js';

const dbLogger = logger.child({ module: 'db' });

function createDatabase(connectionString: string) {
  const pool = new pg.Pool({
    connectionString,
    max: env.DB_POOL_MAX,
    // Close connections unused for 30 s (Neon may also close idle ones; the pool reopens).
    idleTimeoutMillis: 30_000,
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
  return { pool, db };
}

const database = createDatabase(env.DATABASE_URL);

export type Database = NodePgDatabase<typeof schema>;

/** Drizzle, for repositories. */
export function getDb(): Database {
  return database.db;
}

/**
 * Run `select 1`. Throws if the database can't be reached, or, with `timeoutMs`, doesn't
 * answer in time. Without it the pool's own 10 s connection limit applies.
 */
export async function checkDatabaseConnection(timeoutMs?: number): Promise<void> {
  const { pool } = database;

  const check = (async () => {
    const client = await pool.connect();
    try {
      await client.query('select 1');
    } finally {
      client.release(); // always give the connection back, even if the query failed
    }
  })();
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
  await database.pool.end();
  dbLogger.info('database connections closed');
}
