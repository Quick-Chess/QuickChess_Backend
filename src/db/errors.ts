/**
 * Reading Postgres errors. Drizzle wraps the driver's error (a DrizzleQueryError whose `cause`
 * is the pg error), so the Postgres fields are looked for along the `cause` chain.
 */

/** Postgres error codes we react to (https://www.postgresql.org/docs/current/errcodes-appendix.html). */
export const PG_UNIQUE_VIOLATION = '23505';
/** A row points to one that doesn't exist, e.g. a game saved for a deleted account. */
export const PG_FOREIGN_KEY_VIOLATION = '23503';

export interface PgErrorInfo {
  code: string;
  /** The constraint that refused the row, e.g. "users_username_unique". */
  constraint?: string;
}

/** The Postgres error code (and constraint) inside `error`, if it is one. */
export function findPgError(error: unknown): PgErrorInfo | undefined {
  let current: unknown = error;
  for (let depth = 0; depth < 5 && current instanceof Error; depth++) {
    const fields = current as Error & { code?: unknown; constraint?: unknown };
    if (typeof fields.code === 'string' && /^[0-9A-Z]{5}$/.test(fields.code)) {
      return {
        code: fields.code,
        ...(typeof fields.constraint === 'string' && { constraint: fields.constraint }),
      };
    }
    current = current.cause;
  }
  return undefined;
}
