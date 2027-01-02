/**
 * Verifying the email of a new account (GitHub issue #18): sign-up sends a 6-digit code and gives no
 * session; the right code verifies the email and signs the player in; signing in before that sends
 * a new code.
 *
 * The whole app on better-auth's in-memory adapter, with only sendEmail replaced: the tests read the
 * code from the email, as a player does. The module mock needs fresh copies of the app's modules, so
 * this file loads its own (loadApp) instead of the shared testAuth.
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import type { Express } from 'express';
import type { Response } from 'supertest';
import { env as realEnv } from '../../../src/config/env.js';
import type { Email } from '../../../src/services/email.service.js';
import { MINUTE_MS, moveClockBy } from '../../support/clock.js';
import { request } from '../../support/request.js';

jest.setTimeout(20_000);

interface StoredUser {
  emailVerified: boolean;
  verifiedAt?: Date | null;
}

const sendEmail = jest.fn<(email: Email) => Promise<boolean>>();
let app: Express;
let store: {
  user: StoredUser[];
  session: object[];
  account: object[];
  verification: { value: string }[];
};

async function loadApp(settings: { testVerificationCode?: string } = {}): Promise<void> {
  jest.resetModules();
  jest.unstable_mockModule('../../../src/config/env.js', () => ({
    env: { ...realEnv, ...settings },
  }));
  jest.unstable_mockModule('../../../src/services/email.service.js', () => ({
    sendEmail,
    isEmailConfigured: () => true,
  }));
  const { memoryAdapter } = await import('better-auth/adapters/memory');
  const { createAuth, setAuth } = await import('../../../src/auth/auth.js');
  const { createApp } = await import('../../../src/app.js');
  store = { user: [], session: [], account: [], verification: [] };
  setAuth(createAuth(memoryAdapter(store as unknown as Parameters<typeof memoryAdapter>[0])));
  app = createApp();
}

beforeEach(async () => {
  sendEmail.mockReset();
  sendEmail.mockResolvedValue(true);
  await loadApp();
});

afterEach(() => {
  jest.useRealTimers();
});

const EMAIL = 'alice@example.com';
const PASSWORD = 'correct horse';

const post = (path: string, body: object) => request(app).post(`/api/auth${path}`).send(body);
const signUp = () =>
  post('/sign-up/email', { username: 'alice', email: EMAIL, password: PASSWORD });
const signIn = (password = PASSWORD) => post('/sign-in/username', { username: 'alice', password });
const verify = (otp: string) => post('/email-otp/verify-email', { email: EMAIL, otp });
const resend = (email = EMAIL) =>
  post('/email-otp/send-verification-otp', { email, type: 'email-verification' });

/** The code in the newest email. */
function lastCode(): string {
  const code = /\b\d{6}\b/.exec(sendEmail.mock.lastCall?.[0].text ?? '')?.[0];
  if (!code) throw new Error('no code was sent');
  return code;
}

/** A 6-digit code that isn't this one. */
const otherThan = (code: string) => (code === '111111' ? '222222' : '111111');

/** The session cookies an answer sets, as a browser would send them back ('' = none). */
function sessionCookie(res: Response): string {
  return ([] as string[])
    .concat(res.headers['set-cookie'] ?? [])
    .map((cookie) => cookie.split(';')[0]!)
    .filter((pair) => pair.startsWith('qc.session') && !pair.endsWith('='))
    .join('; ');
}

describe('sign-up', () => {
  it('sends one code to the email, stores it hashed, and gives no session', async () => {
    const res = await signUp();

    expect(res.status).toBe(200);
    expect(sessionCookie(res)).toBe('');
    expect(store.session).toEqual([]);
    expect(store.user).toEqual([expect.objectContaining({ emailVerified: false })]);
    expect(sendEmail).toHaveBeenCalledTimes(1);
    expect(sendEmail.mock.lastCall![0]).toMatchObject({
      type: 'verify-email',
      to: EMAIL,
      userId: expect.any(String),
    });
    expect(store.verification).toHaveLength(1);
    expect(JSON.stringify(store.verification)).not.toContain(lastCode());
    expect(JSON.stringify(res.body)).not.toContain(lastCode());
  });

  it('the email cannot be sent → the account is still created, and Resend sends a code', async () => {
    sendEmail.mockRejectedValueOnce(new Error('SES is down'));

    expect((await signUp()).status).toBe(200);
    expect(store.user).toHaveLength(1);

    await resend().expect(200);
    expect((await verify(lastCode())).status).toBe(200);
  });
});

describe('entering the code', () => {
  beforeEach(async () => {
    await signUp().expect(200);
  });

  it('the right one → verified and signed in; the answer has no token and no id', async () => {
    const res = await verify(lastCode());

    expect(res.status).toBe(200);
    expect(res.body.user).toMatchObject({ username: 'alice', email: EMAIL, emailVerified: true });
    expect(res.body).not.toHaveProperty('token');
    expect(res.body.user).not.toHaveProperty('id');
    expect(store.user[0]!.emailVerified).toBe(true);
    expect(store.user[0]!.verifiedAt).toEqual(expect.anything());

    const me = await request(app).get('/me').set('Cookie', sessionCookie(res));
    expect(me.status).toBe(200);
    expect(me.body.user).toMatchObject({ username: 'alice', emailVerified: true });
    expect(me.body.user).not.toHaveProperty('verifiedAt');
  });

  it('a wrong one → 400 INVALID_OTP, no session; the right one still works', async () => {
    const wrong = await verify(otherThan(lastCode()));

    expect(wrong.status).toBe(400);
    expect(wrong.body.code).toBe('INVALID_OTP');
    expect(sessionCookie(wrong)).toBe('');
    expect(store.user[0]!.emailVerified).toBe(false);
    expect((await verify(lastCode())).status).toBe(200);
  });

  it('3 wrong ones use the code up: even the right one is refused, until Resend', async () => {
    const first = lastCode();
    for (let i = 0; i < 3; i++) await verify(otherThan(first)).expect(400);

    const refused = await verify(first);
    expect(refused.status).toBe(403);
    expect(refused.body.code).toBe('TOO_MANY_ATTEMPTS');
    expect(store.user[0]!.emailVerified).toBe(false);

    await resend().expect(200);
    expect((await verify(lastCode())).status).toBe(200);
  });

  it('after 10 minutes → 400 OTP_EXPIRED', async () => {
    moveClockBy(10 * MINUTE_MS + 1_000);

    const res = await verify(lastCode());

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('OTP_EXPIRED');
    expect(store.user[0]!.emailVerified).toBe(false);
  });

  it('a code works once', async () => {
    const code = lastCode();
    await verify(code).expect(200);

    const again = await verify(code);

    expect(again.status).toBe(400);
    expect(sessionCookie(again)).toBe('');
  });
});

describe('Resend', () => {
  it('sends a new code; the one before stops working', async () => {
    await signUp().expect(200);
    const first = lastCode();

    await resend().expect(200);

    expect(sendEmail).toHaveBeenCalledTimes(2);
    const second = lastCode();
    // One time in a million the two codes are the same.
    if (second !== first) expect((await verify(first)).status).toBe(400);
    expect((await verify(second)).status).toBe(200);
  });

  it('a verified or unknown email gets no code, with the same answer', async () => {
    await signUp().expect(200);
    const unverified = await resend();
    await verify(lastCode()).expect(200);
    sendEmail.mockClear();

    const verified = await resend();
    const unknown = await resend('nobody@example.com');

    for (const res of [verified, unknown]) {
      expect(res.status).toBe(200);
      expect(res.body).toEqual(unverified.body);
    }
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it.each(['sign-in', 'forget-password'])('no codes of type %s → 400', async (type) => {
    await signUp().expect(200);
    sendEmail.mockClear();

    const res = await post('/email-otp/send-verification-otp', { email: EMAIL, type });

    expect(res.status).toBe(400);
    expect(res.body.code).toBe('VALIDATION_ERROR');
    expect(sendEmail).not.toHaveBeenCalled();
  });
});

describe('signing in before the email is verified', () => {
  beforeEach(async () => {
    await signUp().expect(200);
    sendEmail.mockClear();
  });

  it.each([
    ['username', '/sign-in/username', { username: 'ALICE' }],
    ['email', '/sign-in/email', { email: 'Alice@Example.com' }],
  ])('by %s → 403 EMAIL_NOT_VERIFIED with the email, and a code', async (_by, path, login) => {
    const res = await post(path, { ...login, password: PASSWORD });

    expect(res.status).toBe(403);
    expect(res.body).toMatchObject({ code: 'EMAIL_NOT_VERIFIED', details: { email: EMAIL } });
    expect(sessionCookie(res)).toBe('');
    expect(store.session).toEqual([]);
    expect(sendEmail).toHaveBeenCalledTimes(1);

    expect((await verify(lastCode())).status).toBe(200);
  });

  it('a wrong password → 401 without the email, and no code', async () => {
    const res = await signIn('wrong password');

    expect(res.status).toBe(401);
    expect(JSON.stringify(res.body)).not.toContain(EMAIL);
    expect(sendEmail).not.toHaveBeenCalled();
  });

  it('once verified, signing in works and sends nothing', async () => {
    await resend().expect(200);
    await verify(lastCode()).expect(200);
    sendEmail.mockClear();

    const res = await signIn();

    expect(res.status).toBe(200);
    expect(sessionCookie(res)).toContain('qc.session_token=');
    expect(sendEmail).not.toHaveBeenCalled();
  });
});

describe('the rest', () => {
  it('on the test database every code is the fixed one (the end-to-end tests)', async () => {
    await loadApp({ testVerificationCode: '123456' });
    await signUp().expect(200);

    expect(lastCode()).toBe('123456');
    expect((await verify('123456')).status).toBe(200);
  });

  it.each([
    '/send-verification-email',
    '/email-otp/check-verification-otp',
    '/sign-in/email-otp',
    '/email-otp/request-password-reset',
    '/forget-password/email-otp',
    '/email-otp/reset-password',
    '/email-otp/request-email-change',
    '/email-otp/change-email',
  ])('the unused route %s → 404', async (path) => {
    const res = await post(path, { email: EMAIL, otp: '123456', password: PASSWORD });

    expect(res.status).toBe(404);
  });
});
