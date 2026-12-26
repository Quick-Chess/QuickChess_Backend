/**
 * Input rules for POST /games/bot (GitHub issue #62).
 *
 * The allowed Elo range is the engine's own (from its handshake) and the longest think time is
 * BOT_MAX_MOVETIME_MS, so the schema is built per request from those limits.
 */
import { z } from 'zod';
import { LEVEL_CHARACTER_IDS } from '../engine/characters.js';
import { BOT_LEVELS, CUSTOM_THINK_MS, type StrengthLimits } from '../engine/strength.js';
import { DEFAULT_TIME_CONTROL } from '../game/types.js';
import { visibilitySchema } from './games.validators.js';

const wholeNumber = (name: string, min: number, max: number) =>
  z
    .number({ error: `${name} must be a whole number from ${min} to ${max}` })
    .int(`${name} must be a whole number from ${min} to ${max}`)
    .min(min, `${name} must be a whole number from ${min} to ${max}`)
    .max(max, `${name} must be a whole number from ${min} to ${max}`);

/**
 * { characterId } (#141), { level } (the level's character; an alias kept for one release) or
 * { elo, thinkMs? } (the custom strength), plus color (default 'random') and timeControl
 * (optional; only 10+0 for now).
 */
export function buildCreateBotGameSchema(limits: StrengthLimits) {
  const elo = limits.eloRange ?? { min: 0, max: -1 }; // no range known: every Elo is refused
  return z
    .object(
      {
        characterId: z
          .enum(LEVEL_CHARACTER_IDS as [string, ...string[]], {
            error: `characterId must be one of: ${LEVEL_CHARACTER_IDS.join(', ')}`,
          })
          .optional(),
        level: wholeNumber('level', 1, BOT_LEVELS.length).optional(),
        elo: wholeNumber('elo', elo.min, elo.max).optional(),
        thinkMs: wholeNumber('thinkMs', CUSTOM_THINK_MS.min, limits.maxMovetimeMs).optional(),
        color: z
          .enum(['white', 'black', 'random'], { error: 'Must be "white", "black" or "random"' })
          .default('random'),
        visibility: visibilitySchema,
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
      const given = [input.characterId, input.level, input.elo].filter((v) => v !== undefined);
      if (given.length !== 1) {
        ctx.addIssue({
          code: 'custom',
          path: ['characterId'],
          message: 'Give one of: a characterId, a level (1–8) or a custom elo',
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
