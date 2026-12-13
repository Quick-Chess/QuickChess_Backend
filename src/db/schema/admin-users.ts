/**
 * admin_users — who may use the admin dashboard. Separate from `users`: an admin account can't
 * play, and a player account can't open the dashboard. Created with `npm run admin:create`.
 *
 * username and email are stored lowercase, like in `users`.
 */
import { pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export const adminUsers = pgTable('admin_users', {
  id: uuid().primaryKey().defaultRandom(),
  username: text().notNull().unique(),
  email: text().notNull().unique(),
  passwordHash: text().notNull(), // bcrypt hash, never the password itself
  createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
});

export type AdminUserRow = typeof adminUsers.$inferSelect;
export type NewAdminUserRow = typeof adminUsers.$inferInsert;
