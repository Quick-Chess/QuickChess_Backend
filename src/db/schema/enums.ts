/**
 * Fixed value lists, stored as Postgres enums: the database itself refuses any other value.
 *
 * Adding a value later = a small migration (ALTER TYPE … ADD VALUE). Removing one is hard in
 * Postgres, so only list values that are meant to stay.
 */
import { pgEnum } from 'drizzle-orm/pg-core';
import type { GameEndReason } from '../../game/types.js';

export const colorEnum = pgEnum('color', ['white', 'black']);

const END_REASONS = [
  'checkmate',
  'resignation',
  'timeout',
  'no_first_move',
  'disconnected',
  'stalemate',
  'insufficient_material',
  'threefold_repetition',
  'fifty_move_rule',
  'draw_agreed',
  'aborted', // bot games: no result, not counted (GitHub issues #153, #61)
] as const satisfies readonly GameEndReason[];

// Compile-time check the other way round: every GameEndReason is in the list. A new ending
// added to game/types.ts without a migration fails `npm run typecheck` here.
type MissingEndReason = Exclude<GameEndReason, (typeof END_REASONS)[number]>;
const everyEndReasonListed: [MissingEndReason] extends [never] ? true : MissingEndReason = true;
void everyEndReasonListed;

export const gameEndReasonEnum = pgEnum('game_end_reason', END_REASONS);
