/**
 * refresh_tokens — the old login's renewable logins, one row per device.
 *
 * UNUSED since GitHub issue #131: sessions are better-auth's (sessions.ts). The table stays until
 * #137 drops it (with users.password_hash), so #131's deploy needs no migration and can be rolled
 * back. Nothing reads or writes it; its rows go with their users (ON DELETE CASCADE).
 */
import { pgTable, primaryKey, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { users } from './users.js';

export const refreshTokens = pgTable(
  'refresh_tokens',
  {
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    tokenId: text().notNull(), // 16 random characters, new on every renewal
    expiresAt: timestamp({ withTimezone: true }).notNull(), // moves forward on every renewal
  },
  (table) => [primaryKey({ columns: [table.userId, table.tokenId] })],
);

export type RefreshTokenRow = typeof refreshTokens.$inferSelect;
