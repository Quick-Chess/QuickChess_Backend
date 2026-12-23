/**
 * Input rules for POST /games/bot (GitHub issue #62).
 *
 * The allowed Elo range is the engine's own (from its handshake) and the longest think time is
 * BOT_MAX_MOVETIME_MS, so the schema is built per request from those limits.
 */
import { z } from 'zod';
import { BOT_LEVELS, CUSTOM_THINK_MS, type StrengthLimits } from '../engine/strength.js';
import { DEFAULT_TIME_CONTROL } from '../game/types.js';

const wholeNumber = (name: string, min: number, max: number) =>
  z
    .number({ error: `${name} must be a whole number from ${min} to ${max}` })
    .int(`${name} must be a whole number from ${min} to ${max}`)
    .min(min, `${name} must be a whole number from ${min} to ${max}`)
    .max(max, `${name} must be a whole number from ${min} to ${max}`);

/**
 * { level } or { elo, thinkMs? }, plus color (default 'random') and timeControl (optional; only
 * 10+0 for now). Characters (#141) will add { characterId }; `level` stays as an alias.
 */
export function buildCreateBotGameSchema(limits: StrengthLimits) {
  const elo = limits.eloRange ?? { min: 0, max: -1 }; // no range known: every Elo is refused
  return z
    .object(
      {
        level: wholeNumber('level', 1, BOT_LEVELS.length).optional(),
        elo: wholeNumber('elo', elo.min, elo.max).optional(),
        thinkMs: wholeNumber('thinkMs', CUSTOM_THINK_MS.min, limits.maxMovetimeMs).optional(),
        color: z
          .enum(['white', 'black', 'random'], { error: 'Must be "white", "black" or "random"' })
          .default('random'),
        timeControl: z
          .object(
            {
              initialMs: z.literal(DEFAULT_TIME_CONTROL.initialMs),
              incrementMs: z.literal(DEFAULT_TIME_CONTROL.incrementMs),
            },
            { error: 'Bot games use 10+0 for now: { initialMs: 600000, incrementMs: 0 }' },
          )
          .optional(),
      },
      { error: 'Send a JSON object, e.g. { "level": 3 }' },
    )
    .superRefine((input, ctx) => {
      if ((input.level === undefined) === (input.elo === undefined)) {
        ctx.addIssue({
          code: 'custom',
          path: ['level'],
          message: 'Give either a level (1–8) or a custom elo, not both',
        });
      }
      if (input.thinkMs !== undefined && input.elo === undefined) {
        ctx.addIssue({
          code: 'custom',
          path: ['thinkMs'],
          message: 'thinkMs goes with a custom elo (a level has its own think time)',
        });
      }
    });
}

export type CreateBotGameInput = z.infer<ReturnType<typeof buildCreateBotGameSchema>>;
