/**
 * Input rules for the /games endpoints.
 */
import { z } from 'zod';
import { GAME_ID_PATTERN } from '../game/game-id.js';

/** POST /games — body is optional; no color means 'random'. */
export const createGameSchema = z
  .object({
    color: z
      .enum(['white', 'black', 'random'], { error: 'Must be "white", "black" or "random"' })
      .default('random'),
  })
  .default({ color: 'random' });

/**
 * GET /me/past-games?result=&page= — both optional: all results, page 1.
 * The page is capped so a typo can't ask the database to skip millions of rows.
 */
export const pastGamesSchema = z.object({
  result: z
    .enum(['all', 'win', 'loss', 'draw'], { error: 'Must be "all", "win", "loss" or "draw"' })
    .default('all'),
  page: z.coerce
    .number({ error: 'Must be a page number' })
    .int('Must be a whole number')
    .min(1, 'Pages start at 1')
    .max(10_000, 'Must be at most 10000')
    .default(1),
});

/**
 * `:id` in `/games/:id` and `/me/past-games/:id` — a well-formed game id (8 characters from
 * the game id alphabet). A saved game keeps the id it had while it was played.
 */
export const gameIdSchema = z.object({
  id: z.string().regex(GAME_ID_PATTERN, 'Must be a valid game id'),
});

/** POST /ws-tickets { gameId } (GitHub issue #99). */
export const wsTicketSchema = z.object({
  gameId: z.string().regex(GAME_ID_PATTERN, 'Must be a valid game id'),
});
