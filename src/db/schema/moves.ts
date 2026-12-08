/**
 * moves — the moves of a saved game, one row per half-move ("ply": 1 = White's first move).
 *
 * Only for games where BOTH players had accounts. Moves that were taken back are not saved;
 * this is the final move list. Deleting a game deletes its moves.
 */
import { integer, pgTable, primaryKey, text } from 'drizzle-orm/pg-core';
import { colorEnum } from './enums.js';
import { games } from './games.js';

export const moves = pgTable(
  'moves',
  {
    gameId: text()
      .notNull()
      .references(() => games.id, { onDelete: 'cascade' }),
    ply: integer().notNull(),
    color: colorEnum().notNull(),
    fromSquare: text().notNull(), // "e2"
    toSquare: text().notNull(), // "e4"
    promotion: text(), // "q" | "r" | "b" | "n", or null
    san: text().notNull(), // chess notation: "Nf3", "exd5+"
    // The mover's time left right after this move (increment included). With the previous
    // value, it gives how long the move took.
    clockMsLeft: integer().notNull(),
  },
  (table) => [primaryKey({ columns: [table.gameId, table.ply] })],
);

export type MoveRow = typeof moves.$inferSelect;
export type NewMoveRow = typeof moves.$inferInsert;
