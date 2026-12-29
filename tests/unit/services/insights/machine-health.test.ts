/**
 * The machine's CPU, memory and swap for Insights (GitHub issue #262):
 * src/services/insights/machine-health.ts.
 */
import { describe, expect, it } from '@jest/globals';
import {
  machinePercent,
  parseMeminfo,
  processPercent,
  readMachineHealth,
  sumCoreTimes,
} from '../../../../src/services/insights/machine-health.js';

const core = (user: number, sys: number, idle: number, nice = 0, irq = 0) => ({
  times: { user, nice, sys, idle, irq },
});

describe('sumCoreTimes', () => {
  it('adds every core: busy is everything but idle', () => {
    expect(sumCoreTimes([core(100, 50, 850), core(300, 100, 590, 5, 5)])).toEqual({
      busyMs: 560,
      totalMs: 2000,
    });
  });

  it('is zero without cores', () => {
    expect(sumCoreTimes([])).toEqual({ busyMs: 0, totalMs: 0 });
  });
});

describe('machinePercent', () => {
  it('the busy share of the time between the two samples', () => {
    expect(
      machinePercent({ busyMs: 1000, totalMs: 10_000 }, { busyMs: 1500, totalMs: 12_000 }),
    ).toBe(25);
  });

  it('rounds to 0.1 %', () => {
    expect(machinePercent({ busyMs: 0, totalMs: 0 }, { busyMs: 1, totalMs: 3 })).toBe(33.3);
  });

  it('is 0 when idle and 100 when every core was busy', () => {
    expect(machinePercent({ busyMs: 5, totalMs: 10 }, { busyMs: 5, totalMs: 20 })).toBe(0);
    expect(machinePercent({ busyMs: 5, totalMs: 10 }, { busyMs: 15, totalMs: 20 })).toBe(100);
  });

  it('is null when no time passed (or the counters went back)', () => {
    expect(machinePercent({ busyMs: 5, totalMs: 10 }, { busyMs: 5, totalMs: 10 })).toBeNull();
    expect(machinePercent({ busyMs: 5, totalMs: 10 }, { busyMs: 1, totalMs: 4 })).toBeNull();
  });
});

describe('processPercent', () => {
  it('CPU time over the wall time of all cores', () => {
    // 500 ms of CPU (300 user + 200 system) in 1 s on 2 cores: a quarter of the machine.
    expect(
      processPercent({ user: 0, system: 0 }, { user: 300_000, system: 200_000 }, 1000, 2),
    ).toBe(25);
  });

  it('one core fully busy on a 2-core machine is 50 %', () => {
    expect(processPercent({ user: 1000, system: 0 }, { user: 1_001_000, system: 0 }, 1000, 2)).toBe(
      50,
    );
  });

  it('never goes over 100 % (timer rounding)', () => {
    expect(processPercent({ user: 0, system: 0 }, { user: 3_000_000, system: 0 }, 1000, 2)).toBe(
      100,
    );
  });

  it('is null without elapsed time or cores', () => {
    expect(processPercent({ user: 0, system: 0 }, { user: 5, system: 0 }, 0, 2)).toBeNull();
    expect(processPercent({ user: 0, system: 0 }, { user: 5, system: 0 }, 1000, 0)).toBeNull();
  });
});

describe('parseMeminfo', () => {
  const MEMINFO = [
    'MemTotal:         934912 kB',
    'MemFree:          159744 kB',
    'MemAvailable:     307200 kB',
    'Buffers:           10240 kB',
    'SwapCached:        10240 kB',
    'SwapTotal:       2097148 kB',
    'SwapFree:        1994748 kB',
  ].join('\n');

  it('reads available memory and swap, in MB', () => {
    expect(parseMeminfo(MEMINFO)).toEqual({
      availableMb: 300,
      swapTotalMb: 2048,
      swapFreeMb: 1948,
    });
  });

  it('leaves out what is missing (no swap lines)', () => {
    expect(parseMeminfo('MemAvailable:  1024 kB\n')).toEqual({
      availableMb: 1,
      swapTotalMb: undefined,
      swapFreeMb: undefined,
    });
  });

  it('does not take SwapCached for SwapTotal, or MemFree for MemAvailable', () => {
    expect(parseMeminfo('SwapCached:  10240 kB\nMemFree:  2048 kB\n')).toEqual({
      availableMb: undefined,
      swapTotalMb: undefined,
      swapFreeMb: undefined,
    });
  });
});

describe('readMachineHealth', () => {
  it('reports this machine: cores, CPU since the previous read, load, memory', () => {
    const health = readMachineHealth();
    expect(health.cores).toBeGreaterThanOrEqual(1);
    expect(health.loadAverage).toHaveLength(3);
    expect(health.memoryMb.total).toBeGreaterThan(0);
    expect(health.memoryMb.available).toBeGreaterThan(0);
    expect(health.memoryMb.available).toBeLessThanOrEqual(health.memoryMb.total);
    for (const value of [health.cpuPercent.process, health.cpuPercent.machine]) {
      if (value !== null) {
        expect(value).toBeGreaterThanOrEqual(0);
        expect(value).toBeLessThanOrEqual(100);
      }
    }
    // Swap is known on Linux only; both or neither.
    expect(health.memoryMb.swapTotal === null).toBe(health.memoryMb.swapUsed === null);
  });

  it('counts the work between two reads', () => {
    readMachineHealth();
    const until = performance.now() + 200;
    while (performance.now() < until) {
      // busy on purpose: this process uses CPU between the reads
    }
    const { cpuPercent } = readMachineHealth();
    expect(cpuPercent.process).toBeGreaterThan(0);
  });
});
