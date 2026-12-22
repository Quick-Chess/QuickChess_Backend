/**
 * verifications — better-auth's one-time codes and links (GitHub issue #130, src/auth/auth.ts):
 * email verification and password reset (later, #18 and #20). Each row expires.
 *
 * Shaped from the schema better-auth's generator produces, with this project's conventions
 * (timestamptz, snake_case names).
 */
import { index, pgTable, text, timestamp, uuid } from 'drizzle-orm/pg-core';

export const verifications = pgTable(
  'verifications',
  {
    id: uuid().primaryKey().defaultRandom(),
    // What it is for, e.g. an email address being verified.
    identifier: text().notNull(),
    value: text().notNull(),
    expiresAt: timestamp({ withTimezone: true }).notNull(),
    createdAt: timestamp({ withTimezone: true }).notNull().defaultNow(),
    updatedAt: timestamp({ withTimezone: true })
      .notNull()
      .defaultNow()
      .$onUpdate(() => new Date()),
  },
  (table) => [index('verifications_identifier_idx').on(table.identifier)],
);
