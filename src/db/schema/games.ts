/**
 * games — one row per FINISHED game.
 *
 * Live games run in server memory; a game is written here once, when it ends, with its moves
 * (see moves.ts). An account's win/loss record = its rows by white_user_id / black_user_id,
 * with `winner`. Each side also keeps the username it played under.
 *
 * Bot games (GitHub issues #153, #60): `bot_color` is set, the bot's side has no user id, and its name
 * is the display label ("Stockfish · Level 5"). For games between two people every bot column is
 * null (a check constraint), so games saved before #60 read as human games.
 */
import { sql } from 'drizzle-orm';
import {
  boolean,
  check,
  index,
  integer,
  pgTable,
  smallint,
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

    // The game this one was a rematch of (null if none, or if that game wasn't saved). Only games
    // from before GitHub issue #177 have one: rematch was removed, new games leave it empty.
    rematchOf: text().references((): AnyPgColumn => games.id, { onDelete: 'set null' }),

    // Bot games (#153, used from #60). bot_color null = a game between two people.
    botColor: colorEnum(),
    botLevel: smallint(), // 1–8, or null for a custom Elo
    botElo: smallint(), // the approximate Elo shown; null for full strength
    botMovetimeMs: integer(), // the think time chosen, before the clock budget
    engineVersion: text(), // e.g. "Stockfish 17": traces strength changes after an upgrade
    botCharacterId: text(), // the named opponent (#141); null until characters exist
    takebackCount: smallint().notNull().default(0), // #94
    hintsUsed: smallint().notNull().default(0), // #142
    hintPlies: smallint()
      .array()
      .notNull()
      .default(sql`'{}'::smallint[]`), // the plies hinted
    // Any takeback or hint: not counted in the player's record (#94, #142).
    assisted: boolean().notNull().default(false),

    // Public or private (GitHub issues #201, #202): chosen at creation, never changed. A public
    // game can be replayed by anyone signed in and is listed on both players' profiles; a private
    // one is seen by its two players only. Games saved before #202 are private.
    visibility: text().notNull().default('private'),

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
    // A profile's public games, newest first (#202): keyset pages by (ended_at, id), one index
    // per seat. Partial: private games, most of the table, are left out.
    index('games_white_public_ended_idx')
      .on(table.whiteUserId, table.endedAt.desc(), table.id.desc())
      .where(sql`${table.visibility} = 'public'`),
    index('games_black_public_ended_idx')
      .on(table.blackUserId, table.endedAt.desc(), table.id.desc())
      .where(sql`${table.visibility} = 'public'`),
    check('games_visibility_check', sql`${table.visibility} in ('public', 'private')`),
    // A human game has no bot details at all.
    check(
      'games_bot_columns_check',
      sql`${table.botColor} is not null or (${table.botLevel} is null and ${table.botElo} is null and ${table.botMovetimeMs} is null and ${table.engineVersion} is null and ${table.botCharacterId} is null)`,
    ),
    // The bot's side is never an account.
    check(
      'games_bot_seat_check',
      sql`${table.botColor} is null or (${table.botColor} = 'white' and ${table.whiteUserId} is null) or (${table.botColor} = 'black' and ${table.blackUserId} is null)`,
    ),
  ],
);

export type GameRow = typeof games.$inferSelect;
export type NewGameRow = typeof games.$inferInsert;
