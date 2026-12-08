/**
 * games — one row per FINISHED game that had at least one logged-in player.
 *
 * Live games run in server memory; a game is written here once, when it ends (with its moves,
 * if both players had accounts; see moves.ts). Guest-vs-guest games are not saved.
 *
 * Players: a guest exists only in server memory, so it can't point to a row. Each side keeps
 * its name and kind; `*_user_id` is set only when that side was logged in. An account's
 * win/loss record = its rows by white_user_id / black_user_id, with `winner`.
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
import { colorEnum, gameEndReasonEnum, playerKindEnum } from './enums.js';
import { users } from './users.js';

export const games = pgTable(
  'games',
  {
    id: text().primaryKey(), // the 8-character id from the game link

    // If an account is ever deleted, its games stay (for the opponent's history), unlinked.
    whiteUserId: uuid().references(() => users.id, { onDelete: 'set null' }),
    whiteName: text().notNull(),
    whiteKind: playerKindEnum().notNull(),
    blackUserId: uuid().references(() => users.id, { onDelete: 'set null' }),
    blackName: text().notNull(),
    blackKind: playerKindEnum().notNull(),

    winner: colorEnum(), // null = draw
    endReason: gameEndReasonEnum().notNull(),

    initialMs: integer().notNull(), // time control: 600000 = 10 minutes
    incrementMs: integer().notNull(),
    whiteMsLeft: integer().notNull(), // the clocks when the game ended
    blackMsLeft: integer().notNull(),

    finalFen: text().notNull(), // the final position
    moveCount: integer().notNull(), // also for games whose moves aren't saved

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
  ],
);

export type GameRow = typeof games.$inferSelect;
export type NewGameRow = typeof games.$inferInsert;
