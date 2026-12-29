/**
 * How busy the machine is, for Insights and the load-test dashboard (GitHub issue #262): CPU use
 * of this process and of the whole machine, the load average, and the machine's memory and swap.
 * On a small server (1 GB), swapping is the first sign of trouble.
 *
 * CPU use is measured between two reads: each read reports the time since the previous one (the
 * first, since the server started), as a percentage of all cores together (100 = every core
 * busy).
 */
import { readFileSync } from 'node:fs';
import os from 'node:os';

const MB = 1024 * 1024;

export interface MachineHealth {
  cores: number;
  /** 0–100 % of all cores since the previous read; null when no time has passed. */
  cpuPercent: { process: number | null; machine: number | null };
  /** The 1-, 5- and 15-minute load averages (runnable processes; 0 on Windows). */
  loadAverage: [number, number, number];
  memoryMb: {
    total: number;
    available: number;
    /** Linux only (/proc/meminfo); null elsewhere. */
    swapTotal: number | null;
    swapUsed: number | null;
  };
}

/** The time all cores spent busy and in total, in milliseconds (from os.cpus()). */
export interface CoreTimes {
  busyMs: number;
  totalMs: number;
}

export function sumCoreTimes(cpus: readonly { times: os.CpuInfo['times'] }[]): CoreTimes {
  let busyMs = 0;
  let totalMs = 0;
  for (const { times } of cpus) {
    const total = times.user + times.nice + times.sys + times.idle + times.irq;
    totalMs += total;
    busyMs += total - times.idle;
  }
  return { busyMs, totalMs };
}

const round = (n: number) => Math.round(n * 10) / 10;
const clampPercent = (n: number) => round(Math.min(100, Math.max(0, n)));

/** The machine's CPU use between two samples, or null when no time passed. */
export function machinePercent(before: CoreTimes, after: CoreTimes): number | null {
  const total = after.totalMs - before.totalMs;
  if (total <= 0) return null;
  return clampPercent(((after.busyMs - before.busyMs) / total) * 100);
}

/**
 * This process's CPU use between two samples: its CPU time (process.cpuUsage(), microseconds)
 * over the wall time of all cores. Null when no time passed.
 */
export function processPercent(
  before: NodeJS.CpuUsage,
  after: NodeJS.CpuUsage,
  elapsedMs: number,
  cores: number,
): number | null {
  if (elapsedMs <= 0 || cores <= 0) return null;
  const usedMs = (after.user - before.user + after.system - before.system) / 1000;
  return clampPercent((usedMs / (elapsedMs * cores)) * 100);
}

/** MemAvailable, SwapTotal and SwapFree from /proc/meminfo, in MB; undefined when missing. */
export function parseMeminfo(text: string): {
  availableMb?: number;
  swapTotalMb?: number;
  swapFreeMb?: number;
} {
  const kb = (name: string) => {
    const match = new RegExp(`^${name}:\\s+(\\d+)\\s*kB`, 'm').exec(text);
    return match ? Math.round(Number(match[1]) / 1024) : undefined;
  };
  return {
    availableMb: kb('MemAvailable'),
    swapTotalMb: kb('SwapTotal'),
    swapFreeMb: kb('SwapFree'),
  };
}

function readMeminfo(): ReturnType<typeof parseMeminfo> {
  try {
    return parseMeminfo(readFileSync('/proc/meminfo', 'utf8'));
  } catch {
    return {}; // not Linux
  }
}

// The previous sample: at the start, so the first read covers the time since then.
let previous = {
  at: performance.now(),
  cores: sumCoreTimes(os.cpus()),
  process: process.cpuUsage(),
};

/** The machine now, and its CPU use since the previous read. */
export function readMachineHealth(): MachineHealth {
  const cpus = os.cpus();
  const cores = Math.max(1, cpus.length);
  const sample = { at: performance.now(), cores: sumCoreTimes(cpus), process: process.cpuUsage() };
  const cpuPercent = {
    process: processPercent(previous.process, sample.process, sample.at - previous.at, cores),
    machine: machinePercent(previous.cores, sample.cores),
  };
  previous = sample;

  const meminfo = readMeminfo();
  const [one = 0, five = 0, fifteen = 0] = os.loadavg();
  return {
    cores,
    cpuPercent,
    loadAverage: [round(one), round(five), round(fifteen)],
    memoryMb: {
      total: Math.round(os.totalmem() / MB),
      available: meminfo.availableMb ?? Math.round(os.freemem() / MB),
      swapTotal: meminfo.swapTotalMb ?? null,
      swapUsed:
        meminfo.swapTotalMb !== undefined && meminfo.swapFreeMb !== undefined
          ? meminfo.swapTotalMb - meminfo.swapFreeMb
          : null,
    },
  };
}
