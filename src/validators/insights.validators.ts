/** Input rules for the /insights endpoints (GitHub issue #106). */
import { z } from 'zod';
import { TREND_RANGES } from '../services/insights/insights.service.js';

/** GET /insights/trends?range=24h|7d|30d&utcOffset=<minutes the viewer is ahead of UTC> */
export const trendsQuerySchema = z.object({
  range: z.enum(TREND_RANGES).default('24h'),
  /** So an hour or a day starts on the viewer's clock (India: 330). Whole quarters of an hour. */
  utcOffset: z.coerce
    .number()
    .int()
    .min(-720)
    .max(840)
    .refine((minutes) => minutes % 15 === 0, 'Must be a multiple of 15 minutes')
    .default(0),
});
