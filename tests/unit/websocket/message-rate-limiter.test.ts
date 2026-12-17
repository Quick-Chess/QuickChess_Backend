import { describe, expect, it } from '@jest/globals';
import {
  MessageRateLimiter,
  type RateDecision,
} from '../../../src/websocket/message-rate-limiter.js';

// The production values (.env.example).
const LIMITS = { messagesPerSecond: 10, burst: 20, strikesBeforeClose: 3 };
const START = 1_000_000;

/** `count` messages at the same moment; their decisions. */
function sendAt(limiter: MessageRateLimiter, now: number, count: number): RateDecision[] {
  return Array.from({ length: count }, () => limiter.checkMessage(now));
}

/** A limiter whose burst is used up at START. */
function emptyLimiter(): MessageRateLimiter {
  const limiter = new MessageRateLimiter(LIMITS, START);
  sendAt(limiter, START, LIMITS.burst);
  return limiter;
}

describe('MessageRateLimiter', () => {
  it('allows a burst of `burst` messages at once; the next one is over the limit', () => {
    const limiter = new MessageRateLimiter(LIMITS, START);

    expect(sendAt(limiter, START, 20)).toEqual(Array(20).fill('allow'));
    expect(limiter.checkMessage(START)).toBe('warn');
  });

  it('refills at messagesPerSecond: 100 ms later, one more message is allowed', () => {
    const limiter = emptyLimiter();

    expect(limiter.checkMessage(START + 50)).not.toBe('allow'); // half a message refilled
    expect(limiter.checkMessage(START + 100)).toBe('allow');
  });

  it('never refills above the burst, however long the connection is quiet', () => {
    const limiter = emptyLimiter();
    const later = START + 60_000;

    expect(sendAt(limiter, later, 20)).toEqual(Array(20).fill('allow'));
    expect(limiter.checkMessage(later)).toBe('warn');
  });

  it('sending steadily at the rate is never limited', () => {
    const limiter = emptyLimiter();

    for (let i = 1; i <= 100; i++) {
      expect(limiter.checkMessage(START + i * 100)).toBe('allow'); // 10 a second
    }
  });

  it('over the limit: one warning a second, the messages in between are dropped', () => {
    const limiter = emptyLimiter();

    expect(limiter.checkMessage(START)).toBe('warn');
    expect(sendAt(limiter, START, 50)).toEqual(Array(50).fill('drop'));
    expect(limiter.checkMessage(START + 50)).toBe('drop'); // half a message refilled
    // 1 s later: what refilled is allowed, the next one over the limit is warned about again.
    expect(sendAt(limiter, START + 1_000, 10)).toEqual(Array(10).fill('allow'));
    expect(limiter.checkMessage(START + 1_000)).toBe('warn');
  });

  it('the third warning within a minute closes the connection', () => {
    const limiter = emptyLimiter();

    expect(limiter.checkMessage(START)).toBe('warn');
    // Each moment uses up what refilled since the last, then goes over the limit again.
    sendAt(limiter, START + 1_000, 10);
    expect(limiter.checkMessage(START + 1_000)).toBe('warn');
    sendAt(limiter, START + 2_000, 10);
    expect(limiter.checkMessage(START + 2_000)).toBe('close');
  });

  it('warnings older than a minute no longer count', () => {
    const limiter = emptyLimiter();
    limiter.checkMessage(START); // strike 1
    sendAt(limiter, START + 1_000, 10);
    limiter.checkMessage(START + 1_000); // strike 2

    // 60 s after strike 1, it no longer counts: this one is the second, not the third.
    const later = START + 60_000;
    sendAt(limiter, later, 20);
    expect(limiter.checkMessage(later)).toBe('warn');
  });

  it('each connection has its own limiter', () => {
    const flooding = emptyLimiter();
    const quiet = new MessageRateLimiter(LIMITS, START);

    expect(flooding.checkMessage(START)).toBe('warn');
    expect(quiet.checkMessage(START)).toBe('allow');
  });
});
