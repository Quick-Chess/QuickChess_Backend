/**
 * Sign-in and sign-up limits per IP address (GitHub issue #5): better-auth's own limiter, with
 * the default settings (RATE_LIMIT_SIGN_IN 10, RATE_LIMIT_SIGN_UP 5, RATE_LIMIT_VERIFY_EMAIL 3), the
 * address read from X-Real-IP (the header nginx sets). Resend has better-auth's own limit (#18).
 *
 * The counts live in better-auth's memory for the whole file, so every test uses its own
 * addresses. Sign-ups are sent with an invalid username: the limiter counts them before any
 * check, and no account (no bcrypt) is made.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import { createApp } from '../../../src/app.js';
import { setLogListener, type LogDetails } from '../../../src/lib/logger/index.js';
import { clearLiveMetrics, readTraffic } from '../../../src/services/insights/live-metrics.js';
import { MINUTE_MS, moveClockBy } from '../../support/clock.js';
import { request } from '../../support/request.js';
import { clearUsers } from '../../support/test-auth.js';

jest.setTimeout(20_000);

const app = createApp();

beforeEach(() => {
  clearUsers();
  clearLiveMetrics();
});

afterEach(() => {
  jest.useRealTimers();
  setLogListener(undefined);
});

/** A sign-up refused by validation (400) unless the limit refuses it first (429). */
function signUpFrom(ip: string) {
  return request(app)
    .post('/api/auth/sign-up/email')
    .set('X-Real-IP', ip)
    .send({ username: 'ab', email: 'someone@example.com', password: 'password123' });
}

/** A sign-in with a wrong password (401) unless the limit refuses it first (429). */
function signInFrom(ip: string, route: 'username' | 'email' = 'username') {
  const body =
    route === 'username'
      ? { username: 'nobody', password: 'wrong-password' }
      : { email: 'nobody@example.com', password: 'wrong-password' };
  return request(app).post(`/api/auth/sign-in/${route}`).set('X-Real-IP', ip).send(body);
}

async function sendTimes(times: number, send: () => Promise<{ status: number }>) {
  const statuses: number[] = [];
  for (let i = 0; i < times; i++) statuses.push((await send()).status);
  return statuses;
}

describe('sign-up: 5 per address, the count starting again after an hour without one', () => {
  it("the 6th sign-up from one address → better-auth's 429 with X-Retry-After", async () => {
    expect(await sendTimes(5, () => signUpFrom('198.51.100.1'))).toEqual(Array(5).fill(400));

    const res = await signUpFrom('198.51.100.1');
    expect(res.status).toBe(429);
    expect(res.body).toEqual({ message: 'Too many requests. Please try again later.' });
    const wait = Number(res.headers['x-retry-after']);
    expect(wait).toBeGreaterThan(0);
    expect(wait).toBeLessThanOrEqual(60 * 60);
  });

  it('another address has its own count', async () => {
    await sendTimes(6, () => signUpFrom('198.51.100.2'));
    expect((await signUpFrom('198.51.100.3')).status).toBe(400);
  });

  it('an hour after the last allowed sign-up, the count starts again', async () => {
    await sendTimes(5, () => signUpFrom('198.51.100.4'));
    expect((await signUpFrom('198.51.100.4')).status).toBe(429);

    moveClockBy(60 * MINUTE_MS);
    expect((await signUpFrom('198.51.100.4')).status).toBe(400);
  });

  it('the hour runs from the last allowed sign-up, not the first: slow ones still add up', async () => {
    await sendTimes(4, () => signUpFrom('198.51.100.5'));
    moveClockBy(50 * MINUTE_MS);
    expect((await signUpFrom('198.51.100.5')).status).toBe(400); // the 5th, 50 min after the 1st

    moveClockBy(50 * MINUTE_MS); // 100 min after the first, but only 50 after the last
    expect((await signUpFrom('198.51.100.5')).status).toBe(429);
  });
});

describe('sign-in: 10 per address and route, the count starting again after 15 minutes', () => {
  it('the 11th sign-in from one address → 429; the email route has its own count', async () => {
    expect(await sendTimes(10, () => signInFrom('203.0.113.1'))).toEqual(Array(10).fill(401));
    expect((await signInFrom('203.0.113.1')).status).toBe(429);

    expect((await signInFrom('203.0.113.1', 'email')).status).toBe(401);
  });

  it('15 minutes after the last allowed sign-in, the count starts again', async () => {
    await sendTimes(10, () => signInFrom('203.0.113.2'));
    expect((await signInFrom('203.0.113.2')).status).toBe(429);

    moveClockBy(15 * MINUTE_MS);
    expect((await signInFrom('203.0.113.2')).status).toBe(401);
  });
});

describe('verifying an email (#18): 3 codes and 3 Resends per address and minute', () => {
  const email = 'nobody@example.com';
  it.each([
    ['entering a code', '/api/auth/email-otp/verify-email', { email, otp: '000000' }, 400],
    [
      'Resend',
      '/api/auth/email-otp/send-verification-otp',
      { email, type: 'email-verification' },
      200,
    ],
  ])('%s: the 4th → 429; a minute later it works again', async (what, path, body, allowed) => {
    const ip = what === 'Resend' ? '192.0.2.1' : '192.0.2.2';
    const send = () => request(app).post(path).set('X-Real-IP', ip).send(body);

    expect(await sendTimes(4, send)).toEqual([allowed, allowed, allowed, 429]);

    moveClockBy(MINUTE_MS);
    expect((await send()).status).toBe(allowed);
  });
});

describe('a refused request is seen', () => {
  it('in the request log (warn, with the address) and in the Insights numbers', async () => {
    await sendTimes(5, () => signUpFrom('198.51.100.6'));
    const logs: LogDetails[] = [];
    setLogListener((entry) => logs.push(entry.details));

    expect((await signUpFrom('198.51.100.6')).status).toBe(429);
    await new Promise((resolve) => setImmediate(resolve)); // the log line is written on 'close'

    expect(logs).toContainEqual(
      expect.objectContaining({
        level: 'warn',
        message: 'request completed',
        data: expect.objectContaining({ url: '/api/auth/sign-up/email', status: 429 }),
      }),
    );
    expect(readTraffic().rateLimitedLastHour).toBe(1);
  });
});
