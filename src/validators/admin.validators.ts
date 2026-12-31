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

/** GET /admin/bots?range=7d|30d&utcOffset: bot games over the range (#95). */
export const botStatsSchema = z.object({
  range: z.enum(['7d', '30d']).default('30d'),
  /** Minutes the browser's time zone is ahead of UTC, so a day starts at local midnight. */
  utcOffset: z.coerce.number().int().min(-840).max(840).default(0),
});

/** POST /admin/test-email { to, subject, message } */
export const testEmailSchema = z.object({
  to: z.string().trim().pipe(z.email('Must be an email address')),
  // A subject is one line: line breaks become spaces.
  subject: z
    .string()
    .trim()
    .min(1)
    .max(200)
    .transform((value) => value.replace(/\s*[\r\n]+\s*/g, ' ')),
  message: z.string().trim().min(1).max(10_000),
});

// ── Users (GitHub issue #133) ────────────────────────────────────────────────

/** GET /admin/users?search&page&pageSize: newest accounts first. */
export const userListSchema = z.object({
  /** Part of a username (usernames are stored lowercase). */
  search: z.string().trim().toLowerCase().max(100).optional(),
  page: z.coerce.number().int().min(1).max(10_000).default(1),
  pageSize: z.coerce.number().int().min(1).max(100).default(20),
});

/** The :username in /admin/users/:username/… (stored lowercase). */
export const usernameParamSchema = z.object({
  username: z.string().trim().toLowerCase().min(1).max(30),
});

/** POST /admin/users/:username/ban { reason, days? } */
export const banUserSchema = z.object({
  /** Shown to the player when they try to sign in, so it is required. */
  reason: z
    .string()
    .trim()
    .min(1, 'Give a reason: the player sees it')
    .max(200, 'Reason must be at most 200 characters'),
  /** How long the ban lasts, in days; missing = until an admin lifts it. */
  days: z.number().int().min(1).max(3650).optional(),
});
