/**
 * Input rules for player profiles and public games (GitHub issue #202).
 */
import { z } from 'zod';
import {
  decodeCursor,
  PUBLIC_GAMES_DEFAULT_LIMIT,
  PUBLIC_GAMES_MAX_LIMIT,
} from '../services/public-games.service.js';
import { hasUsernameFormat } from './auth.validators.js';

/**
 * `:username` in `/players/:username`: the sign-up rules (3–30 visible ASCII characters, not an
 * email), compared trimmed and lowercase as usernames are stored.
 */
export const profileUsernameSchema = z.object({
  username: z
    .string()
    .trim()
    .toLowerCase()
    .min(3, 'Must be at least 3 characters')
    .max(30, 'Must be at most 30 characters')
    .refine(hasUsernameFormat, 'Must be a valid username'),
});

/** GET /players/:username/public-games?cursor=&limit= — limit 1–50 (20); cursor from nextCursor. */
export const publicGamesQuerySchema = z.object({
  limit: z.coerce
    .number({ error: 'Must be a number' })
    .int('Must be a whole number')
    .min(1, 'Must be at least 1')
    .max(PUBLIC_GAMES_MAX_LIMIT, `Must be at most ${PUBLIC_GAMES_MAX_LIMIT}`)
    .default(PUBLIC_GAMES_DEFAULT_LIMIT),
  cursor: z
    .string()
    .max(200, 'Must be a cursor from nextCursor')
    .optional()
    .transform((value, context) => {
      if (value === undefined) return undefined;
      const key = decodeCursor(value);
      if (!key) {
        context.addIssue({ code: 'custom', message: 'Must be a cursor from nextCursor' });
        return z.NEVER;
      }
      return key;
    }),
});
