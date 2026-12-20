import { integer, pgTable, real, timestamp } from 'drizzle-orm/pg-core';

/**
 * The live numbers every 5 minutes, for the Insights trends (GitHub issue #106). Counts and
 * timings only: no player, name or address. Kept 30 days, then deleted by the server itself.
 */
export const insightSnapshots = pgTable('insight_snapshots', {
  takenAt: timestamp({ withTimezone: true }).primaryKey(),
  onlinePlayers: integer().notNull(), // with a game open or calling the API in the last 5 minutes
  playersInGames: integer().notNull(),
  liveGames: integer().notNull(),
  waitingGames: integer().notNull(),
  connections: integer().notNull(), // open WebSockets
  requestsPerMinute: real().notNull(),
  p95Ms: integer(), // null: no request in those minutes
  serverErrorRate: real(), // 5xx share, 0–1; null: no request
  eventLoopDelayMs: real().notNull(), // p99 of the event-loop delay
  memoryRssMb: integer().notNull(),
});

export type InsightSnapshotRow = typeof insightSnapshots.$inferSelect;
