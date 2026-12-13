/**
 * logs — one row per log entry: when it was logged, and everything else about it in one JSON
 * column, e.g.
 *
 *   logged_at: 2026-12-13 10:15:00.123+00
 *   details:   { "level": "info", "service": "http", "message": "request completed",
 *                "context": { "requestId": "…", "userId": "…", "username": "dan@1" },
 *                "data": { "method": "POST", "url": "/games", "status": 201, "durationMs": 12 } }
 *
 * The time is a real column, with an index, because every dashboard query picks a time range:
 * Postgres finds those rows through the index instead of reading the whole table.
 */
import { bigint, index, jsonb, pgTable, timestamp } from 'drizzle-orm/pg-core';
import type { LogDetails } from '../../lib/logger/types.js';

export const logs = pgTable(
  'logs',
  {
    id: bigint({ mode: 'number' }).primaryKey().generatedAlwaysAsIdentity(), // 1, 2, 3, …
    loggedAt: timestamp({ withTimezone: true }).notNull(),
    details: jsonb().$type<LogDetails>().notNull(),
  },
  (table) => [index('logs_logged_at_idx').on(table.loggedAt)],
);
