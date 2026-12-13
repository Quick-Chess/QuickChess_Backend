/** Input rules for the /admin endpoints. */
import { z } from 'zod';

/** Which logs the dashboard shows: GET /admin/logs and GET /admin/logs/summary. */
export const logFiltersSchema = z.object({
  range: z.enum(['1h', '24h', '7d', '30d']).default('24h'),
  /** 'error' includes fatal. */
  level: z.enum(['info', 'warn', 'error']).optional(),
  service: z.string().max(50).optional(),
  /** Text to find anywhere in an entry: a username, request id, game id, … */
  search: z.string().trim().max(200).optional(),
  /** Minutes the browser's time zone is ahead of UTC, so a chart's day starts at local midnight. */
  utcOffset: z.coerce.number().int().min(-840).max(840).default(0),
});

export const logListSchema = logFiltersSchema.extend({
  /** Only entries older than this one (the next page). */
  before: z.coerce.number().int().positive().optional(),
  limit: z.coerce.number().int().min(1).max(200).default(50),
});
