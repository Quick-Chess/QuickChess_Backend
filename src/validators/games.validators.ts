/**
 * Input rules for the /games endpoints.
 */
import { z } from 'zod';
import { GAME_ID_PATTERN } from '../game/game-id.js';

/**
 * Public or private (GitHub issue #201), chosen at creation and never changed; private when not
 * given. Also in POST /games/bot (validators/bots.validators.ts).
 */
export const visibilitySchema = z
  .enum(['public', 'private'], { error: 'Must be "public" or "private"' })
  .default('private');

/** POST /games — body is optional; no color means 'random', no visibility means 'private'. */
export const createGameSchema = z
  .object({
    color: z
      .enum(['white', 'black', 'random'], { error: 'Must be "white", "black" or "random"' })
      .default('random'),
    visibility: visibilitySchema,
  })
  .default({ color: 'random', visibility: 'private' });

/**
 * GET /games/spectate?waiting= (GitHub issue #243): `waiting=false` leaves out the games still
 * waiting for their second player (the list's "Hide waiting games"). Default: included.
 */
export const spectateListSchema = z.object({
  waiting: z
    .enum(['true', 'false'], { error: 'Must be "true" or "false"' })
    .default('true')
    .transform((value) => value === 'true'),
});

/**
 * GET /me/past-games?result=&opponent=&page= — all optional: all results, every opponent
 * (people and the computer, #62), page 1.
 * The page is capped so a typo can't ask the database to skip millions of rows.
 */
export const pastGamesSchema = z.object({
  result: z
    .enum(['all', 'win', 'loss', 'draw'], { error: 'Must be "all", "win", "loss" or "draw"' })
    .default('all'),
  opponent: z
    .enum(['all', 'human', 'bot'], { error: 'Must be "all", "human" or "bot"' })
    .default('all'),
  page: z.coerce
    .number({ error: 'Must be a page number' })
    .int('Must be a whole number')
    .min(1, 'Pages start at 1')
    .max(10_000, 'Must be at most 10000')
    .default(1),
});

/** GET /me/stats?opponent=human|bot — default human: the record against people (#62). */
export const statsSchema = z.object({
  opponent: z.enum(['human', 'bot'], { error: 'Must be "human" or "bot"' }).default('human'),
});

/**
 * `:id` in `/games/:id` and `/me/past-games/:id` — a well-formed game id (8 characters from
 * the game id alphabet). A saved game keeps the id it had while it was played.
 */
export const gameIdSchema = z.object({
  id: z.string().regex(GAME_ID_PATTERN, 'Must be a valid game id'),
});
