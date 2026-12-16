/**
 * refresh_tokens — one row per login: a user logged in on two devices has two rows.
 *
 * The row holds what makes a refresh token valid, not the token itself (a signed JWT, see
 * lib/auth/tokens.ts). Logging out deletes the row, and that device can't renew any more.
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
