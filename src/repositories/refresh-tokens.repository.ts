/**
 * Logins that can be renewed: the `refresh_tokens` table (src/db/schema/refresh-tokens.ts).
 *
 * Like users.repository.ts: Postgres here, replaced by an in-memory version in tests; the app
 * calls it through getRefreshTokensRepository().
 */
import { and, eq, gt, lte } from 'drizzle-orm';
import { getDb } from '../db/client.js';
import { refreshTokens, users } from '../db/schema/index.js';
import type { RefreshTokenKey } from '../lib/auth/tokens.js';

export interface RefreshTokensRepository {
  insert(key: RefreshTokenKey, expiresAt: Date): Promise<void>;
  /**
   * Give the row a new id and expiry. Returns the user's username, or undefined if nothing
   * changed: there is no row with this id (any more), or it has expired.
   */
  renew(
    key: RefreshTokenKey,
    renewal: { newTokenId: string; now: Date; expiresAt: Date },
  ): Promise<string | undefined>;
  /** Delete this login. True if a row was deleted (false: it was already gone or replaced). */
  remove(key: RefreshTokenKey): Promise<boolean>;
  /** Remove this user's rows that expired (logins that were never logged out). */
  removeExpiredTokens(userId: string, now: Date): Promise<void>;
}

/** The real implementation (exported for its own tests, tests/db/). */
export const postgresRefreshTokensRepository: RefreshTokensRepository = {
  async insert(key, expiresAt) {
    await getDb()
      .insert(refreshTokens)
      .values({ ...key, expiresAt });
  },

  // One statement that checks and changes the id, so of several requests renewing at the same
  // moment only one succeeds. Joined with users to get the username in the same call.
  async renew({ userId, tokenId }, { newTokenId, now, expiresAt }) {
    const [renewed] = await getDb()
      .update(refreshTokens)
      .set({ tokenId: newTokenId, expiresAt })
      .from(users)
      .where(
        and(
          eq(users.id, refreshTokens.userId),
          eq(refreshTokens.userId, userId),
          eq(refreshTokens.tokenId, tokenId),
          gt(refreshTokens.expiresAt, now),
        ),
      )
      .returning({ username: users.username });
    return renewed?.username;
  },

  async remove({ userId, tokenId }) {
    const deleted = await getDb()
      .delete(refreshTokens)
      .where(and(eq(refreshTokens.userId, userId), eq(refreshTokens.tokenId, tokenId)))
      .returning({ userId: refreshTokens.userId });
    return deleted.length > 0;
  },

  async removeExpiredTokens(userId, now) {
    await getDb()
      .delete(refreshTokens)
      .where(and(eq(refreshTokens.userId, userId), lte(refreshTokens.expiresAt, now)));
  },
};

let repository: RefreshTokensRepository = postgresRefreshTokensRepository;

/** Replace where refresh tokens are stored (tests use an in-memory one). */
export function setRefreshTokensRepository(replacement: RefreshTokensRepository): void {
  repository = replacement;
}

/** The active repository: `getRefreshTokensRepository().insert(key, expiresAt)`. */
export const getRefreshTokensRepository = (): RefreshTokensRepository => repository;
