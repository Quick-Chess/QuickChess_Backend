/**
 * users — one row per account.
 *
 * username and email are stored lowercase (the validators lowercase them), so "Prakash" and
 * "prakash" are the same account. The unique constraints make the database refuse duplicates
 * even if two sign-ups with the same name arrive at the same moment. Their names are exported
 * so the code can tell which one a duplicate hit.
 *
 * It is also better-auth's `user` model (GitHub issue #130, src/auth/auth.ts): name,
 * emailVerified, image (better-auth's own fields) and displayUsername (its username plugin).
 * better-auth keeps the password in `accounts`, not here. passwordHash belonged to the old login
 * and is unused since the switch-over (#131): empty for every account better-auth creates. It is
 * dropped in the second part of GitHub issue #137, in its own deploy: better-auth reads every
 * column listed here, so dropping it in the same deploy that removes it from this file would
 * break the running version for a moment, and a rollback for good.
 *
 * role, banned, banReason and banExpires are better-auth's admin plugin fields (GitHub issue #133):
 * who may use the admin API (/admin), and who may not sign in.
 */
import { boolean, index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export const USERS_USERNAME_UNIQUE = 'users_username_unique';
export const USERS_EMAIL_UNIQUE = 'users_email_unique';

export const users = pgTable(
  'users',
  {
    id: uuid().primaryKey().defaultRandom(),
    username: text().notNull().unique(USERS_USERNAME_UNIQUE),
    email: text().notNull().unique(USERS_EMAIL_UNIQUE),
    passwordHash: text(), // bcrypt hash, never the password itself; the old login only
    // better-auth requires a name; QuickChess shows usernames, so sign-up sets it to the username.
    // The default is only for rows created by the old sign-up (and existing rows when the column
    // is added).
    name: text().notNull().default(''),
    emailVerified: boolean().notNull().default(false),
    image: text(),
    // better-auth's username plugin field for a display form; sign-up sets it to the username.
    // QuickChess shows `username`.
    displayUsername: text(),
    // 'user' or 'admin' (the admin plugin, #133). Only 'admin' may use the dashboard (/admin);
    // an admin is a normal player as well.
    role: text().notNull().default('user'),
    // A banned user can't sign in (403 BANNED_USER); banning also ends their sessions (#133).
    banned: boolean().notNull().default(false),
    // Why, as the admin wrote it: shown in the dashboard and in the sign-in refusal.
    banReason: text(),
    // When the ban ends by itself; null = until an admin lifts it.
    banExpires: timestamp({ withTimezone: true }),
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
