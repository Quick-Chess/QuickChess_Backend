/**
 * The load-test report (GitHub issue #257, load-tests/lib/summary.ts): k6's summary data as a
 * Markdown table.
 */
import { describe, expect, it } from '@jest/globals';
import {
  allThresholdsPassed,
  REPORTED,
  summaryMarkdown,
  summaryRows,
  TREND_STATS,
  type SummaryData,
} from '../../../load-tests/lib/summary.js';

const DATA: SummaryData = {
  metrics: {
    move_round_trip: {
      type: 'trend',
      contains: 'time',
      values: { avg: 12, med: 8.4, 'p(95)': 40.6, 'p(99)': 120, max: 1530, count: 500 },
      thresholds: { 'p(95)<150': { ok: true } },
    },
    failed_actions: {
      type: 'rate',
      values: { rate: 0.004, passes: 2, fails: 498 },
      thresholds: { 'rate<0.01': { ok: true } },
    },
    refused: { type: 'counter', values: { count: 3, rate: 0.05 } },
    vus: { type: 'gauge', values: { value: 4, min: 0, max: 10 } },
    data_received: { type: 'counter', contains: 'data', values: { count: 1000, rate: 3 } },
  },
};

describe('summaryRows', () => {
  it('shows a time trend as p50 / p95 / p99 / max / count', () => {
    expect(summaryRows(DATA)[0]).toBe(
      '| move_round_trip | p50 8 ms · p95 41 ms · p99 120 ms · max 1.53 s · n 500 | ✅ p(95)<150 |',
    );
  });

  it('shows a rate as a percentage of the total', () => {
    expect(summaryRows(DATA)).toContain('| failed_actions | 0.40 % (2 of 500) | ✅ rate<0.01 |');
  });

  it('shows a counter with its rate per second, and no threshold', () => {
    expect(summaryRows(DATA)).toContain('| refused | 3 (0.05/s) |  |');
  });

  it('keeps the order of REPORTED and leaves out metrics it does not report', () => {
    const names = summaryRows(DATA).map((row) => row.split(' | ')[0]!.slice(2));
    expect(names).toEqual(['move_round_trip', 'refused', 'failed_actions']);
    expect(names.every((name) => REPORTED.includes(name))).toBe(true);
  });

  it('marks a failed threshold', () => {
    const failed: SummaryData = {
      metrics: {
        bot_answer: {
          type: 'trend',
          contains: 'time',
          values: { med: 900, 'p(95)': 4100, 'p(99)': 5000, max: 6000, count: 10 },
          thresholds: { 'p(95)<3000': { ok: false } },
        },
      },
    };
    expect(summaryRows(failed)[0]).toContain('❌ p(95)<3000');
  });

  it('shows a dash for a stat k6 did not compute', () => {
    const partial: SummaryData = {
      metrics: { pair_time: { type: 'trend', contains: 'time', values: { med: 5, count: 1 } } },
    };
    expect(summaryRows(partial)[0]).toContain('p95 – · p99 –');
  });
});

describe('allThresholdsPassed and summaryMarkdown', () => {
  it('passes when every threshold passed, or there are none', () => {
    expect(allThresholdsPassed(DATA)).toBe(true);
    expect(allThresholdsPassed({ metrics: {} })).toBe(true);
  });

  it('fails when any threshold failed', () => {
    const data: SummaryData = {
      metrics: {
        ...DATA.metrics,
        failed_actions: {
          ...DATA.metrics.failed_actions!,
          thresholds: { 'rate<0.01': { ok: false } },
        },
      },
    };
    expect(allThresholdsPassed(data)).toBe(false);
    expect(summaryMarkdown('A', data)).toMatch(/^### A: a threshold failed/);
  });

  it('is a heading and a table', () => {
    const lines = summaryMarkdown('A: games between people', DATA).split('\n');
    expect(lines[0]).toBe('### A: games between people: all thresholds passed');
    expect(lines[2]).toBe('| Metric | Value | Threshold |');
    expect(lines[3]).toBe('| --- | --- | --- |');
    expect(lines).toHaveLength(4 + summaryRows(DATA).length + 1);
  });

  it('asks k6 for every stat it shows', () => {
    expect(TREND_STATS).toEqual(expect.arrayContaining(['med', 'p(95)', 'p(99)', 'max', 'count']));
  });
});
