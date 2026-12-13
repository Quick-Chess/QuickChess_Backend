/** Log entries: the `logs` table (src/db/schema/logs.ts). */
import { and, count, desc, gte, lt, sql, type SQL } from 'drizzle-orm';
import { getDb } from '../db/client.js';
import { logs } from '../db/schema/index.js';
import type { LogEntry } from '../lib/logger/types.js';

export async function insertLogs(entries: LogEntry[]): Promise<void> {
  await getDb().insert(logs).values(entries);
}

// ── Reading them, for the admin dashboard ────────────────────────────────────

export interface LogFilters {
  from: Date;
  to?: Date;
  /** 'error' includes fatal. */
  level?: 'info' | 'warn' | 'error';
  service?: string;
  search?: string;
}

// Values inside the JSON column, as text.
const level = sql<string>`${logs.details}->>'level'`;
const service = sql<string>`${logs.details}->>'service'`;
const message = sql<string>`${logs.details}->>'message'`;
const code = sql<string | null>`${logs.details}->'data'->>'code'`;
const method = sql<string>`${logs.details}->'data'->>'method'`;
const status = sql`(${logs.details}->'data'->>'status')::int`;
const durationMs = sql`(${logs.details}->'data'->>'durationMs')::float8`;
// '/games/eXGVAqYv/join?x=1' → '/games/:id/join', so all games count as one endpoint
const endpoint = sql<string>`regexp_replace(split_part(${logs.details}->'data'->>'url', '?', 1), '(games)/[^/]+', '\\1/:id')`;

const isWarning = sql`${level} = 'warn'`;
const isError = sql`${level} in ('error', 'fatal')`;
const isRequest = sql`${service} = 'http' and ${message} = 'request completed'`;

const countWhere = (condition: SQL) => sql<number>`(count(*) filter (where ${condition}))::int`;
/** The response time that this share of the requests (0.95 = 95%) stayed under. */
const buildResponseTime = (share: number) =>
  sql<
    number | null
  >`percentile_cont(${sql.raw(String(share))}) within group (order by ${durationMs}) filter (where ${isRequest})`;

function buildFiltersCondition(filters: LogFilters): SQL | undefined {
  return and(
    // The time range: found through the index on logged_at.
    gte(logs.loggedAt, filters.from),
    filters.to && lt(logs.loggedAt, filters.to),
    filters.level && (filters.level === 'error' ? isError : sql`${level} = ${filters.level}`),
    filters.service ? sql`${service} = ${filters.service}` : undefined,
    filters.search
      ? sql`position(lower(${filters.search}) in lower(${logs.details}::text)) > 0`
      : undefined,
  );
}

/** Newest first. */
export function listLogs(filters: LogFilters, page: { before?: number; limit: number }) {
  return getDb()
    .select()
    .from(logs)
    .where(and(buildFiltersCondition(filters), page.before ? lt(logs.id, page.before) : undefined))
    .orderBy(desc(logs.id))
    .limit(page.limit);
}

export async function countTotals(filters: LogFilters) {
  const [totals] = await getDb()
    .select({
      entries: count(),
      warnings: countWhere(isWarning),
      errors: countWhere(isError),
      requests: countWhere(isRequest),
      p95: buildResponseTime(0.95),
      players: sql<number>`count(distinct ${logs.details}->'context'->>'userId')::int`,
    })
    .from(logs)
    .where(buildFiltersCondition(filters));
  return totals!; // a count without "group by" always returns one row
}

/** Counts per time step: bucket 0 starts at `filters.from`. Empty buckets are left out. */
export function countByTime(filters: LogFilters, bucketSeconds: number) {
  const start = filters.from.getTime() / 1000;
  return getDb()
    .select({
      bucket: sql<number>`floor((extract(epoch from ${logs.loggedAt})::float8 - ${start}::float8) / ${bucketSeconds}::float8)::int`,
      info: countWhere(sql`not (${isWarning}) and not (${isError})`),
      warn: countWhere(isWarning),
      error: countWhere(isError),
      p50: buildResponseTime(0.5),
      p95: buildResponseTime(0.95),
    })
    .from(logs)
    .where(buildFiltersCondition(filters))
    .groupBy(sql`1`); // the first column: bucket
}

export function countByService(filters: LogFilters) {
  return getDb()
    .select({
      service,
      total: count(),
      warnings: countWhere(isWarning),
      errors: countWhere(isError),
    })
    .from(logs)
    .where(buildFiltersCondition(filters))
    .groupBy(sql`1`)
    .orderBy(desc(count()));
}

/** The most frequent warnings and errors. */
export function listProblems(filters: LogFilters) {
  return (
    getDb()
      .select({
        level,
        service,
        message,
        code,
        total: count(),
        lastTime: sql<Date>`max(${logs.loggedAt})`,
      })
      .from(logs)
      .where(and(buildFiltersCondition(filters), sql`(${isWarning} or ${isError})`))
      .groupBy(sql`1, 2, 3, 4`)
      // Errors before warnings ('error' and 'fatal' sort before 'warn'), then by count.
      .orderBy(sql`(${level} = 'warn')`, desc(count()))
      .limit(8)
  );
}

/** The most used endpoints. */
export function listEndpoints(filters: LogFilters) {
  return getDb()
    .select({
      method,
      endpoint,
      total: count(),
      failed: countWhere(sql`${status} >= 400`),
      p95: buildResponseTime(0.95),
    })
    .from(logs)
    .where(and(buildFiltersCondition(filters), isRequest))
    .groupBy(sql`1, 2`)
    .orderBy(desc(count()))
    .limit(8);
}
