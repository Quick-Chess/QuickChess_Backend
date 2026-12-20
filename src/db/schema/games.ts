/**
 * games — one row per FINISHED game.
 *
 * Live games run in server memory; a game is written here once, when it ends, with its moves
 * (see moves.ts). An account's win/loss record = its rows by white_user_id / black_user_id,
 * with `winner`. Each side also keeps the username it played under.
 */
import {
  index,
  integer,
  pgTable,
  text,
  timestamp,
  uuid,
  type AnyPgColumn,
} from 'drizzle-orm/pg-core';
import { colorEnum, gameEndReasonEnum } from './enums.js';
import { users } from './users.js';

export const games = pgTable(
  'games',
  {
    id: text().primaryKey(), // the 8-character id from the game link

    // If an account is ever deleted, its games stay (for the opponent's history), unlinked.
    whiteUserId: uuid().references(() => users.id, { onDelete: 'set null' }),
    whiteName: text().notNull(),
    blackUserId: uuid().references(() => users.id, { onDelete: 'set null' }),
    blackName: text().notNull(),

    winner: colorEnum(), // null = draw
    endReason: gameEndReasonEnum().notNull(),

    initialMs: integer().notNull(), // time control: 600000 = 10 minutes
    incrementMs: integer().notNull(),
    whiteMsLeft: integer().notNull(), // the clocks when the game ended
    blackMsLeft: integer().notNull(),

    finalFen: text().notNull(), // the final position
    moveCount: integer().notNull(), // for the past-games list, without reading the moves

    // The game this one was a rematch of (null if none, or if that game wasn't saved).
    rematchOf: text().references((): AnyPgColumn => games.id, { onDelete: 'set null' }),

    createdAt: timestamp({ withTimezone: true }).notNull(), // the link was created
    startedAt: timestamp({ withTimezone: true }).notNull(), // both players were in
    endedAt: timestamp({ withTimezone: true }).notNull(),
  },
  (table) => [
    // "This account's games / stats" looks up by either column.
    index('games_white_user_id_idx').on(table.whiteUserId),
    index('games_black_user_id_idx').on(table.blackUserId),
    // Insights (#106): games per hour/day and the totals over the last 30 days.
    index('games_started_at_idx').on(table.startedAt),
  ],
);

export type GameRow = typeof games.$inferSelect;
export type NewGameRow = typeof games.$inferInsert;
