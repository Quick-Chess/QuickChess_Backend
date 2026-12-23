/**
 * Moving the clock for session expiry (GitHub issue #131) and bans (#133). better-auth reads the
 * time with `new Date()`, so spying on Date.now is not enough. Only Date is faked: real timers keep running,
 * so supertest, sockets and the WebSocket heartbeat still work. Call jest.useRealTimers() after.
 */
import { jest } from '@jest/globals';

const EVERYTHING_BUT_DATE = [
  'hrtime',
  'nextTick',
  'performance',
  'queueMicrotask',
  'requestAnimationFrame',
  'cancelAnimationFrame',
  'requestIdleCallback',
  'cancelIdleCallback',
  'setImmediate',
  'clearImmediate',
  'setInterval',
  'clearInterval',
  'setTimeout',
  'clearTimeout',
] as const;

/** Moves Date forward by `ms` from its current (possibly already moved) time. */
export function moveClockBy(ms: number): void {
  jest.useFakeTimers({ now: Date.now() + ms, doNotFake: [...EVERYTHING_BUT_DATE] });
}

export const MINUTE_MS = 60 * 1000;
export const DAY_MS = 24 * 60 * MINUTE_MS;
