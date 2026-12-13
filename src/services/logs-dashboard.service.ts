/** What the admin dashboard shows about the saved logs. (Saving them: logs.service.ts.) */
import * as logsRepository from '../repositories/logs.repository.js';
import type { LogFilters } from '../repositories/logs.repository.js';

/** The time ranges: the charts show `buckets` steps of `bucketSeconds` each. */
const RANGES = {
  '1h': { bucketSeconds: 2 * 60, buckets: 30 },
  '24h': { bucketSeconds: 60 * 60, buckets: 24 },
  '7d': { bucketSeconds: 6 * 60 * 60, buckets: 28 },
  '30d': { bucketSeconds: 24 * 60 * 60, buckets: 30 },
};

export interface DashboardFilters {
  range: keyof typeof RANGES;
  level?: LogFilters['level'];
  service?: string;
  search?: string;
  utcOffset: number;
}

export async function listLogs(
  filters: DashboardFilters,
  { before, limit }: { before?: number; limit: number },
) {
  const { from } = getTimeRange(filters);
  // One more than asked for tells whether there are more.
  const rows = await logsRepository.listLogs({ ...filters, from }, { before, limit: limit + 1 });
  return { entries: rows.slice(0, limit), hasMore: rows.length > limit };
}

export async function getLogsSummary(filters: DashboardFilters) {
  const { from, previousFrom, previousTo, bucketSeconds, buckets } = getTimeRange(filters);
  const current: LogFilters = { ...filters, from };

  const [totals, previousTotals, timeline, services, problems, endpoints] = await Promise.all([
    logsRepository.countTotals(current),
    logsRepository.countTotals({ ...current, from: previousFrom, to: previousTo }),
    logsRepository.countByTime(current, bucketSeconds),
    // All services, also when one is selected: the dashboard selects one from this list.
    logsRepository.countByService({ ...current, service: undefined }),
    logsRepository.listProblems(current),
    logsRepository.listEndpoints(current),
  ]);

  // The database only returns the buckets that have entries.
  const byBucket = new Map(timeline.map((row) => [row.bucket, row]));
  const filledTimeline = Array.from({ length: buckets }, (_, bucket) => ({
    time: new Date(from.getTime() + bucket * bucketSeconds * 1000),
    ...(byBucket.get(bucket) ?? { bucket, info: 0, warn: 0, error: 0, p50: null, p95: null }),
  }));

  return {
    bucketSeconds,
    totals,
    previousTotals,
    timeline: filledTimeline,
    services,
    problems,
    endpoints,
  };
}

/**
 * When the range starts, e.g. '24h' at 15:20 → 16:00 yesterday: 24 full hours ending at the
 * end of the current one, so every bucket starts on the hour in the admin's time zone.
 * The previous period (for the comparison) has the same length, up to the same moment.
 */
function getTimeRange({ range, utcOffset }: DashboardFilters) {
  const { bucketSeconds, buckets } = RANGES[range];
  const now = Date.now();
  const bucketMs = bucketSeconds * 1000;
  const offsetMs = utcOffset * 60_000;
  const end = (Math.floor((now + offsetMs) / bucketMs) + 1) * bucketMs - offsetMs;
  const length = buckets * bucketMs;
  return {
    bucketSeconds,
    buckets,
    from: new Date(end - length),
    previousFrom: new Date(end - 2 * length),
    previousTo: new Date(now - length),
  };
}
