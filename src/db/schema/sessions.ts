/**
 * sessions — better-auth's sessions (GitHub issues #130, #131, src/auth/auth.ts): one row per
 * signed-in device, the only kind of login. The browser holds the random `token` in a cookie
 * (qc.session_token); signing out deletes the row, which closes its WebSocket connections.
 *
 * Shaped from the schema better-auth's generator produces, with this project's conventions
 * (timestamptz, snake_case names).
 */
import { index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { users } from './users.js';

export const sessions = pgTable(
  'sessions',
  {
    id: uuid().primaryKey().defaultRandom(),
    token: text().notNull().unique(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    ipAddress: text(),
    userAgent: text(),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
    // The admin plugin's (GitHub issue #133): the admin behind an impersonated session. Always
    // null: impersonation is switched off. It is here only because the plugin's schema declares
    // it and better-auth's Drizzle adapter refuses to run without it.
    impersonatedBy: text(),
  },
  (table) => [index('sessions_user_id_idx').on(table.userId)],
);

export type SessionRow = typeof sessions.$inferSelect;
