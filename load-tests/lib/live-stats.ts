/**
 * The live dashboard's numbers (GitHub issue #264): k6's measurements, read as they come
 * (`k6 run --out json=-`, one JSON object a line), grouped into time buckets, and the server's
 * own numbers from /insights/summary. Pure: the unit tests check it, and
 * scripts/load/dashboard.ts feeds it and sends it to the page.
 *
 * Every bucket keeps, per metric: trends as p50 / p95 / p99 / max / count, counters as a sum,
 * rates as fails and total, gauges as the last value. A few metrics are also broken down by a
 * tag (failed steps by `action`, refusals by `reason`, server errors by `code`, bot answers by
 * `level`, requests by endpoint `name`).
 */

/** One measurement from k6's JSON output. */
export interface K6Point {
  metric: string;
  /** Milliseconds since 1970. */
  time: number;
  value: number;
  tags: Record<string, string>;
}

/** A metric's declaration from k6's JSON output: its kind and thresholds. */
export interface K6Metric {
  name: string;
  type: 'trend' | 'counter' | 'rate' | 'gauge';
  contains: string;
  thresholds: string[];
}

export type K6Line = { kind: 'point'; point: K6Point } | { kind: 'metric'; metric: K6Metric };

/** One line of k6's JSON output; undefined for anything else (console text, a summary). */
export function parseK6Line(line: string): K6Line | undefined {
  if (!line.startsWith('{')) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(line);
  } catch {
    return undefined;
  }
  const object = parsed as {
    type?: string;
    metric?: string;
    data?: Record<string, unknown>;
  };
  if (object.type === 'Point' && typeof object.metric === 'string' && object.data) {
    const time = Date.parse(String(object.data.time));
    const value = Number(object.data.value);
    if (!Number.isFinite(time) || !Number.isFinite(value)) return undefined;
    const tags = (object.data.tags ?? {}) as Record<string, string>;
    return { kind: 'point', point: { metric: object.metric, time, value, tags } };
  }
  if (object.type === 'Metric' && object.data && typeof object.data.name === 'string') {
    const thresholds = Array.isArray(object.data.thresholds)
      ? // k6 writes a string, or { threshold: 'p(95)<150', abortOnFail, … } when set with abortOnFail.
        object.data.thresholds
          .map((threshold: unknown) =>
            typeof threshold === 'string'
              ? threshold
              : typeof (threshold as { threshold?: unknown } | null)?.threshold === 'string'
                ? (threshold as { threshold: string }).threshold
                : undefined,
          )
          .filter(
            (expression: string | undefined): expression is string => expression !== undefined,
          )
      : [];
    return {
      kind: 'metric',
      metric: {
        name: object.data.name,
        type: object.data.type as K6Metric['type'],
        contains: String(object.data.contains ?? 'default'),
        thresholds,
      },
    };
  }
  return undefined;
}

/** The value at percentile `p` (0–100) of sorted values: nearest rank, as k6 rounds. */
export function percentile(sorted: readonly number[], p: number): number {
  if (sorted.length === 0) return Number.NaN;
  const index = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[index]!;
}

export interface TrendStats {
  p50: number;
  p95: number;
  p99: number;
  max: number;
  count: number;
}

export function trendStats(values: readonly number[]): TrendStats {
  const sorted = [...values].sort((a, b) => a - b);
  return {
    p50: percentile(sorted, 50),
    p95: percentile(sorted, 95),
    p99: percentile(sorted, 99),
    max: sorted.at(-1) ?? Number.NaN,
    count: sorted.length,
  };
}

/** The tag each broken-down metric is split by. */
export const BREAKDOWNS: Record<string, string> = {
  failed_actions: 'action',
  refused: 'reason',
  app_errors: 'code',
  bot_answer: 'level',
  http_req_duration: 'name',
  http_req_failed: 'name',
};

/** What a bucket (or the whole run) holds; sent to the page as JSON. */
export interface BucketView {
  /** The bucket's start, ms since 1970 (the run: its first measurement). */
  t: number;
  trends: Record<string, TrendStats>;
  counters: Record<string, number>;
  rates: Record<string, { fails: number; total: number }>;
  gauges: Record<string, number>;
  /** metric → tag value → trend (bot_answer, http_req_duration). */
  trendsBy: Record<string, Record<string, TrendStats>>;
  /** metric → tag value → count (refused, app_errors). */
  countsBy: Record<string, Record<string, number>>;
  /** metric → tag value → rate (failed_actions, http_req_failed). */
  ratesBy: Record<string, Record<string, { fails: number; total: number }>>;
}

class Accumulator {
  readonly trends = new Map<string, number[]>();
  readonly counters = new Map<string, number>();
  readonly rates = new Map<string, { fails: number; total: number }>();
  readonly gauges = new Map<string, number>();
  readonly trendsBy = new Map<string, Map<string, number[]>>();
  readonly countsBy = new Map<string, Map<string, number>>();
  readonly ratesBy = new Map<string, Map<string, { fails: number; total: number }>>();
  changed = true;

  constructor(readonly t: number) {}

  add(point: K6Point, type: K6Metric['type']): void {
    this.changed = true;
    const tagName = BREAKDOWNS[point.metric];
    const tagValue = tagName ? point.tags[tagName] : undefined;
    switch (type) {
      case 'trend':
        push(this.trends, point.metric, point.value);
        if (tagValue !== undefined)
          push(nested(this.trendsBy, point.metric), tagValue, point.value);
        break;
      case 'counter':
        this.counters.set(point.metric, (this.counters.get(point.metric) ?? 0) + point.value);
        if (tagValue !== undefined) {
          const counts = nested(this.countsBy, point.metric);
          counts.set(tagValue, (counts.get(tagValue) ?? 0) + point.value);
        }
        break;
      case 'rate':
        addRate(this.rates, point.metric, point.value);
        if (tagValue !== undefined)
          addRate(nested(this.ratesBy, point.metric), tagValue, point.value);
        break;
      case 'gauge':
        this.gauges.set(point.metric, point.value);
        break;
    }
  }

  view(): BucketView {
    const mapTrends = (map: Map<string, number[]>) =>
      Object.fromEntries([...map].map(([key, values]) => [key, trendStats(values)]));
    const mapNested = <V, R>(map: Map<string, Map<string, V>>, convert: (value: V) => R) =>
      Object.fromEntries(
        [...map].map(([metric, inner]) => [
          metric,
          Object.fromEntries([...inner].map(([key, value]) => [key, convert(value)])),
        ]),
      );
    return {
      t: this.t,
      trends: mapTrends(this.trends),
      counters: Object.fromEntries(this.counters),
      rates: Object.fromEntries([...this.rates].map(([key, rate]) => [key, { ...rate }])),
      gauges: Object.fromEntries(this.gauges),
      trendsBy: mapNested(this.trendsBy, (values: number[]) => trendStats(values)),
      countsBy: mapNested(this.countsBy, (count: number) => count),
      ratesBy: mapNested(this.ratesBy, (rate: { fails: number; total: number }) => ({ ...rate })),
    };
  }
}

function push<K>(map: Map<K, number[]>, key: K, value: number): void {
  const list = map.get(key);
  if (list) list.push(value);
  else map.set(key, [value]);
}

function nested<V>(map: Map<string, Map<string, V>>, key: string): Map<string, V> {
  let inner = map.get(key);
  if (!inner) {
    inner = new Map();
    map.set(key, inner);
  }
  return inner;
}

function addRate(map: Map<string, { fails: number; total: number }>, key: string, value: number) {
  const rate = map.get(key) ?? { fails: 0, total: 0 };
  rate.total += 1;
  if (value !== 0) rate.fails += 1;
  map.set(key, rate);
}

/**
 * k6's measurements in buckets of `bucketMs`, and over the whole run. Points of a metric not
 * declared yet are counted by their look: k6 always declares a metric before its first point.
 */
export class LiveStats {
  readonly metrics = new Map<string, K6Metric>();
  private readonly buckets = new Map<number, Accumulator>();
  private readonly total: Accumulator;
  private first: number | undefined;

  constructor(readonly bucketMs = 5000) {
    this.total = new Accumulator(0);
  }

  addLine(line: K6Line): void {
    if (line.kind === 'metric') this.metrics.set(line.metric.name, line.metric);
    else this.addPoint(line.point);
  }

  addPoint(point: K6Point): void {
    const type = this.metrics.get(point.metric)?.type ?? 'counter';
    const start = Math.floor(point.time / this.bucketMs) * this.bucketMs;
    let bucket = this.buckets.get(start);
    if (!bucket) {
      bucket = new Accumulator(start);
      this.buckets.set(start, bucket);
    }
    bucket.add(point, type);
    this.first ??= point.time;
    this.total.add(point, type);
  }

  /** Every bucket, oldest first. */
  allBuckets(): BucketView[] {
    return [...this.buckets.values()].sort((a, b) => a.t - b.t).map((bucket) => bucket.view());
  }

  /** The buckets changed since the last call (each once), oldest first. */
  changedBuckets(): BucketView[] {
    const changed = [...this.buckets.values()].filter((bucket) => bucket.changed);
    for (const bucket of changed) bucket.changed = false;
    return changed.sort((a, b) => a.t - b.t).map((bucket) => bucket.view());
  }

  /** The whole run so far. */
  totals(): BucketView {
    return { ...this.total.view(), t: this.first ?? 0 };
  }

  /** The thresholds k6 declared, by metric. */
  thresholds(): Record<string, string[]> {
    return Object.fromEntries(
      [...this.metrics.values()]
        .filter((metric) => metric.thresholds.length > 0)
        .map((metric) => [metric.name, metric.thresholds]),
    );
  }
}

// ── The server's own numbers ──────────────────────────────────────────────────

/** One reading of /insights/summary, reduced to what the dashboard draws. */
export interface ServerSample {
  t: number;
  /** How long /insights/summary took to answer; null when it failed. */
  answerMs: number | null;
  ok: boolean;
  uptimeSeconds?: number;
  cpuProcess?: number | null;
  cpuMachine?: number | null;
  loadAverage1m?: number;
  memoryAvailableMb?: number;
  memoryTotalMb?: number;
  swapUsedMb?: number | null;
  rssMb?: number;
  heapUsedMb?: number;
  eventLoopP50Ms?: number;
  eventLoopP99Ms?: number;
  eventLoopMaxMs?: number;
  databaseMs?: number | null;
  databaseUp?: boolean;
  connections?: number;
  liveGames?: number;
  waitingGames?: number;
  playersOnline?: number;
  requestsPerMinute?: number;
  serverP95Ms?: number | null;
  serverErrorRate?: number | null;
  rateLimitedLastHour?: number;
}

/** The fields the dashboard uses from /insights/summary (older servers lack `machine`). */
export function serverSample(t: number, answerMs: number, summary: unknown): ServerSample {
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const s = summary as any;
  const server = s?.server ?? {};
  const machine = server.machine;
  return {
    t,
    answerMs,
    ok: true,
    uptimeSeconds: server.uptimeSeconds,
    cpuProcess: machine?.cpuPercent?.process ?? null,
    cpuMachine: machine?.cpuPercent?.machine ?? null,
    loadAverage1m: machine?.loadAverage?.[0],
    memoryAvailableMb: machine?.memoryMb?.available,
    memoryTotalMb: machine?.memoryMb?.total,
    swapUsedMb: machine?.memoryMb?.swapUsed ?? null,
    rssMb: server.memory?.rssMb,
    heapUsedMb: server.memory?.heapUsedMb,
    eventLoopP50Ms: server.eventLoopDelayMs?.p50,
    eventLoopP99Ms: server.eventLoopDelayMs?.p99,
    eventLoopMaxMs: server.eventLoopDelayMs?.max,
    databaseMs: server.database?.queryMs ?? null,
    databaseUp: server.database ? server.database.status === 'up' : undefined,
    connections: server.connections,
    liveGames: s?.games?.live,
    waitingGames: s?.games?.waiting,
    playersOnline: s?.players?.online,
    requestsPerMinute: server.traffic?.requestsPerMinute,
    serverP95Ms: server.traffic?.responseMs?.p95 ?? null,
    serverErrorRate: server.traffic?.serverErrorRate ?? null,
    rateLimitedLastHour: server.traffic?.rateLimitedLastHour,
  };
}

/** Something worth a line in the dashboard's event list. */
export interface DashboardEvent {
  t: number;
  level: 'info' | 'warning' | 'critical';
  text: string;
}

/**
 * What changed between two server readings: a restart (uptime went back), the server not
 * answering or answering again, swap starting, the database going down, CPU or memory running
 * out.
 */
export function serverEvents(
  before: ServerSample | undefined,
  after: ServerSample,
): DashboardEvent[] {
  const events: DashboardEvent[] = [];
  const t = after.t;
  if (!after.ok) {
    if (!before || before.ok)
      events.push({ t, level: 'critical', text: 'The server did not answer' });
    return events;
  }
  if (before && !before.ok) events.push({ t, level: 'info', text: 'The server answers again' });
  const last = before?.ok ? before : undefined;
  if (
    last?.uptimeSeconds !== undefined &&
    after.uptimeSeconds !== undefined &&
    after.uptimeSeconds < last.uptimeSeconds
  ) {
    events.push({
      t,
      level: 'critical',
      text: `The server restarted (up ${after.uptimeSeconds} s): every live game was lost`,
    });
  }
  if (after.databaseUp === false && last?.databaseUp !== false) {
    events.push({ t, level: 'critical', text: 'The database is not answering' });
  }
  const swap = after.swapUsedMb ?? 0;
  const swapBefore = last?.swapUsedMb ?? 0;
  if (last && swap - swapBefore >= 50) {
    events.push({ t, level: 'warning', text: `Swap use rose to ${swap} MB: memory is short` });
  }
  const cpu = after.cpuMachine ?? 0;
  if (cpu >= 90 && (last?.cpuMachine ?? 0) < 90) {
    events.push({ t, level: 'warning', text: `Server CPU at ${cpu} %` });
  }
  const available = after.memoryAvailableMb;
  if (
    available !== undefined &&
    available < 100 &&
    (last?.memoryAvailableMb === undefined || last.memoryAvailableMb >= 100)
  ) {
    events.push({ t, level: 'warning', text: `Only ${available} MB of memory left on the server` });
  }
  return events;
}

/**
 * A k6 threshold such as "p(95)<150" or "rate<0.01", read for drawing: the stat, the limit and
 * whether the value must stay below it. Undefined for a form the dashboard doesn't draw.
 */
export function parseThreshold(
  expression: string,
):
  | { stat: 'p50' | 'p95' | 'p99' | 'max' | 'rate' | 'count'; limit: number; below: boolean }
  | undefined {
  const match =
    /^\s*(p\((\d+(?:\.\d+)?)\)|med|max|rate|count)\s*(<=|<|>=|>)\s*(-?\d+(?:\.\d+)?)\s*$/.exec(
      expression,
    );
  if (!match) return undefined;
  const [, name, p, operator, limit] = match;
  let stat: 'p50' | 'p95' | 'p99' | 'max' | 'rate' | 'count';
  if (name === 'med') stat = 'p50';
  else if (p !== undefined) {
    if (!['50', '95', '99'].includes(p)) return undefined;
    stat = `p${p}` as 'p50' | 'p95' | 'p99';
  } else stat = name as 'max' | 'rate' | 'count';
  return { stat, limit: Number(limit), below: operator!.startsWith('<') };
}

/** One network address of this computer, as os.networkInterfaces() gives it. */
export interface NetworkAddress {
  address: string;
  family: string | number;
  internal: boolean;
}

/** A host that listens on every network of this computer. */
export function isEveryNetwork(host: string): boolean {
  return host === '0.0.0.0' || host === '::';
}

/**
 * The dashboard's addresses to print (#269): this computer's first, then, when it listens on
 * every network (DASHBOARD_HOST=0.0.0.0), one per IPv4 address on the local network.
 */
export function dashboardUrls(
  host: string,
  port: number,
  interfaces: Record<string, NetworkAddress[] | undefined>,
): string[] {
  const url = (address: string) =>
    `http://${address.includes(':') ? `[${address}]` : address}:${port}`;
  if (!isEveryNetwork(host)) return [url(host)];
  const local = Object.values(interfaces)
    .flatMap((addresses) => addresses ?? [])
    .filter((entry) => !entry.internal && (entry.family === 'IPv4' || entry.family === 4))
    .map((entry) => url(entry.address));
  return [url('127.0.0.1'), ...new Set(local)];
}
