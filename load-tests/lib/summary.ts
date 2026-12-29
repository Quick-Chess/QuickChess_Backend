/**
 * The end-of-run report (GitHub issue #257): k6's summary data as a Markdown table, for the
 * workflow's job summary and for docs/performance.md. Pure: the unit tests check it.
 *
 * k6 calls handleSummary(data) with data.metrics: { [name]: { type, contains, values,
 * thresholds? } }. Trends have values avg, med, p(95), p(99), max (the stats in
 * summaryTrendStats); counters count and rate; rates rate, passes, fails.
 */

export interface SummaryMetric {
  type: 'trend' | 'counter' | 'rate' | 'gauge';
  contains?: 'time' | 'data' | 'default';
  values: Record<string, number>;
  thresholds?: Record<string, { ok: boolean }>;
}

export interface SummaryData {
  metrics: Record<string, SummaryMetric>;
}

/** The trend stats every scenario asks k6 for (options.summaryTrendStats). */
export const TREND_STATS = ['avg', 'med', 'p(95)', 'p(99)', 'max', 'count'];

/** The metrics in the report, in this order; k6's own come after the scenario's. */
export const REPORTED = [
  'move_round_trip',
  'move_delivered',
  'bot_answer',
  'pair_time',
  'ws_connect',
  'reconnect_time',
  'sign_in_time',
  'spectator_updates',
  'games_played',
  'refused',
  'failed_actions',
  'app_errors',
  'http_req_duration',
  'http_req_failed',
  'ws_sessions',
  'iterations',
];

function format(value: number | undefined, time: boolean): string {
  if (value === undefined || Number.isNaN(value)) return '–';
  if (time) return value >= 1000 ? `${(value / 1000).toFixed(2)} s` : `${Math.round(value)} ms`;
  return Number.isInteger(value) ? String(value) : value.toFixed(2);
}

function percent(value: number | undefined): string {
  return value === undefined ? '–' : `${(value * 100).toFixed(2)} %`;
}

/** One table row per reported metric that the run has. */
export function summaryRows(data: SummaryData): string[] {
  const rows: string[] = [];
  for (const name of REPORTED) {
    const metric = data.metrics[name];
    if (!metric) continue;
    const time = metric.contains === 'time';
    const v = metric.values;
    let shown: string;
    if (metric.type === 'trend') {
      shown = [
        `p50 ${format(v.med, time)}`,
        `p95 ${format(v['p(95)'], time)}`,
        `p99 ${format(v['p(99)'], time)}`,
        `max ${format(v.max, time)}`,
        `n ${format(v.count, false)}`,
      ].join(' · ');
    } else if (metric.type === 'rate') {
      shown = `${percent(v.rate)} (${format(v.passes, false)} of ${format((v.passes ?? 0) + (v.fails ?? 0), false)})`;
    } else if (metric.type === 'counter') {
      shown = `${format(v.count, false)} (${format(v.rate, false)}/s)`;
    } else {
      shown = `${format(v.value, time)} (max ${format(v.max, time)})`;
    }
    const thresholds = Object.entries(metric.thresholds ?? {});
    const verdict =
      thresholds.length === 0
        ? ''
        : thresholds.map(([rule, result]) => `${result.ok ? '✅' : '❌'} ${rule}`).join('<br>');
    rows.push(`| ${name} | ${shown} | ${verdict} |`);
  }
  return rows;
}

/** Whether every threshold of the run passed. */
export function allThresholdsPassed(data: SummaryData): boolean {
  return Object.values(data.metrics).every((metric) =>
    Object.values(metric.thresholds ?? {}).every((result) => result.ok),
  );
}

/** The whole report: a heading line and the table. */
export function summaryMarkdown(title: string, data: SummaryData): string {
  const verdict = allThresholdsPassed(data) ? 'all thresholds passed' : 'a threshold failed';
  return [
    `### ${title}: ${verdict}`,
    '',
    '| Metric | Value | Threshold |',
    '| --- | --- | --- |',
    ...summaryRows(data),
    '',
  ].join('\n');
}
