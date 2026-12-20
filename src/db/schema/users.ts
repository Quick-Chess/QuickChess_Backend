/**
 * users — one row per account.
 *
 * username and email are stored lowercase (the validators lowercase them), so "Prakash" and
 * "prakash" are the same account. The unique constraints make the database refuse duplicates
 * even if two sign-ups with the same name arrive at the same moment. Their names are exported
 * so the code can tell which one a duplicate hit.
 */
import { index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export const USERS_USERNAME_UNIQUE = 'users_username_unique';
export const USERS_EMAIL_UNIQUE = 'users_email_unique';

export const users = pgTable(
  'users',
  {
    id: uuid().primaryKey().defaultRandom(),
    username: text().notNull().unique(USERS_USERNAME_UNIQUE),
    email: text().notNull().unique(USERS_EMAIL_UNIQUE),
    passwordHash: text().notNull(), // bcrypt hash, never the password itself
    // timestamptz: an exact moment, independent of the server's time zone.
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()), // Drizzle sets it on every update it runs
  },
  // Insights (#106): sign-ups per hour/day.
  (table) => [index('users_created_at_idx').on(table.createdAt)],
);

export type UserRow = typeof users.$inferSelect;
