/**
 * How many messages one WebSocket connection may send (GitHub issue #1).
 *
 * Token bucket: the connection starts with `burst` allowances; each message spends one, and they
 * refill at `messagesPerSecond` (never above `burst`). A message with none left is over the limit.
 *
 * Over the limit, the server answers with an error RATE_LIMITED at most once a second (so a flood
 * of messages doesn't get a flood of answers). Each such warning is a strike; `strikesBeforeClose`
 * strikes within one minute close the connection.
 *
 * The time is a parameter (milliseconds, e.g. Date.now()), so the rules can be tested exactly.
 */

/** One RATE_LIMITED warning a second at most. */
const WARNING_INTERVAL_MS = 1_000;
/** Strikes older than this no longer count. */
const STRIKE_WINDOW_MS = 60_000;

export interface MessageLimits {
  messagesPerSecond: number;
  burst: number;
  strikesBeforeClose: number;
}

/**
 *   'allow' → handle the message
 *   'drop'  → over the limit: ignore it (a warning was sent less than a second ago)
 *   'warn'  → over the limit: ignore it and answer RATE_LIMITED
 *   'close' → over the limit too often: close the connection
 */
export type RateDecision = 'allow' | 'drop' | 'warn' | 'close';

export class MessageRateLimiter {
  private tokens: number;
  private refilledAt: number;
  private warnedAt = -Infinity;
  private strikes: number[] = [];

  constructor(
    private readonly limits: MessageLimits,
    now: number,
  ) {
    this.tokens = limits.burst;
    this.refilledAt = now;
  }

  /** Count one incoming message, received at `now`. */
  checkMessage(now: number): RateDecision {
    this.refill(now);
    if (this.tokens >= 1) {
      this.tokens -= 1;
      return 'allow';
    }

    if (now - this.warnedAt < WARNING_INTERVAL_MS) return 'drop';
    this.warnedAt = now;
    this.strikes = this.strikes.filter((time) => now - time < STRIKE_WINDOW_MS);
    this.strikes.push(now);
    return this.strikes.length >= this.limits.strikesBeforeClose ? 'close' : 'warn';
  }

  private refill(now: number): void {
    const elapsedSeconds = Math.max(0, now - this.refilledAt) / 1000;
    this.tokens = Math.min(
      this.limits.burst,
      this.tokens + elapsedSeconds * this.limits.messagesPerSecond,
    );
    this.refilledAt = now;
  }
}
