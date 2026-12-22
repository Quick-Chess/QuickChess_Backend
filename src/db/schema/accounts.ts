/**
 * accounts — how a user signs in, for better-auth (GitHub issue #130, src/auth/auth.ts).
 *
 *   providerId 'credential' → username/email + password: `password` holds the bcrypt hash
 *   providerId 'google' …   → a linked sign-in provider (later, #135): its tokens
 *
 * One user can have several rows (a password and Google). Shaped from the schema better-auth's
 * generator produces, with this project's conventions (timestamptz, snake_case names).
 */
import { index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';
import { users } from './users.js';

export const accounts = pgTable(
  'accounts',
  {
    id: uuid().primaryKey().defaultRandom(),
    // The user's id at the provider; for 'credential' it is the user's own id.
    accountId: text().notNull(),
    providerId: text().notNull(),
    userId: uuid()
      .notNull()
      .references(() => users.id, { onDelete: 'cascade' }),
    accessToken: text(),
    refreshToken: text(),
    idToken: text(),
    accessTokenExpiresAt: timestamp({ withTimezone: true }),
    refreshTokenExpiresAt: timestamp({ withTimezone: true }),
    scope: text(),
    password: text(), // bcrypt hash, never the password itself ('credential' rows only)
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [index('accounts_user_id_idx').on(table.userId)],
);

export type AccountRow = typeof accounts.$inferSelect;
