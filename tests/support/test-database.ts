/**
 * A real Postgres for the repositories' own tests (#119): PGlite, Postgres compiled to
 * WebAssembly, running inside the test process. Every migration in drizzle/ is applied, so the
 * tests run the exact SQL production runs, with no network and no shared database.
 *
 *   const database = await useTestDatabase();   // in beforeAll: getDb() now points here
 *   await database.empty();                      // in beforeEach: every table emptied
 *   await database.close();                      // in afterAll: getDb() back to normal
 */
import { PGlite } from '@electric-sql/pglite';
import { sql } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/pglite';
import { migrate } from 'drizzle-orm/pglite/migrator';
import { useDatabaseForTests, type Database } from '../../src/db/client.js';
import * as schema from '../../src/db/schema/index.js';
import type { SqlClient } from '../../src/db/test-db-cleanup.js';

const TABLES = [
  'moves',
  'games',
  'refresh_tokens',
  'users',
  'admin_users',
  'logs',
  'insight_snapshots',
  // better-auth (#130)
  'sessions',
  'accounts',
  'verifications',
];

export interface TestDatabase {
  db: Database;
  /** Raw SQL, for setting up rows the repositories can't create (e.g. old timestamps). */
  query<Row = Record<string, unknown>>(text: string, params?: unknown[]): Promise<Row[]>;
  /** The same database as a pg-like client (rows and rowCount), for the one-off data scripts. */
  sqlClient: SqlClient;
  empty(): Promise<void>;
  close(): Promise<void>;
}

export async function useTestDatabase(): Promise<TestDatabase> {
  const client = new PGlite();
  // Same settings as src/db/client.ts: camelCase in TypeScript = snake_case in SQL.
  const pglite = drizzle({ client, schema, casing: 'snake_case' });
  await migrate(pglite, { migrationsFolder: 'drizzle' });
  // The same Drizzle API as node-postgres; only the driver underneath differs.
  const db = pglite as unknown as Database;
  useDatabaseForTests(db);
  return {
    db,
    query: async <Row>(text: string, params?: unknown[]) =>
      (await client.query<Row>(text, params)).rows,
    sqlClient: {
      query: async <Row extends object>(text: string) => {
        const result = await client.query<Row>(text);
        return { rows: result.rows, rowCount: result.affectedRows ?? null };
      },
    },
    empty: async () => {
      await pglite.execute(sql.raw(`truncate ${TABLES.join(', ')} restart identity cascade`));
    },
    close: async () => {
      useDatabaseForTests(undefined);
      await client.close();
    },
  };
}
