/**
 * The minimum app version (GitHub issue #100). tests/setup-env.ts sets MIN_ANDROID_VERSION=1.9.0.
 *
 * The app (GitHub issue #145): its page has the website's origin, it signs in with the website's
 * cookies, and only its User-Agent says it is the app and which version.
 */
import { describe, expect, it } from '@jest/globals';
import supertest from 'supertest';
import { createApp } from '../../../src/app.js';
import { createTestPlayer } from '../../support/players.js';
import { TEST_ORIGIN } from '../../support/request.js';
import { markEmailVerified } from '../../support/test-auth.js';

const app = createApp();
const DOWNLOAD_URL =
  'https://github.com/Quick-Chess/QuickChess_Frontend/releases/latest/download/quickchess.apk';

describe('minimum app version from the User-Agent (#145)', () => {
  const UA = (version: string) =>
    `Mozilla/5.0 (Linux; Android 14; wv) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36 QuickChessAndroid/${version}`;

  it('GET /app/version is public and never 426, so an old app can find out', async () => {
    const res = await supertest(app).get('/app/version').set('User-Agent', UA('0.0.1'));
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ android: { minVersion: '1.9.0', latestUrl: DOWNLOAD_URL } });
  });

  it('/health is never 426', async () => {
    const res = await supertest(app).get('/health').set('User-Agent', UA('0.0.1'));
    expect(res.status).toBe(200);
  });

  async function meWithCookie(userAgent: string) {
    const player = await createTestPlayer();
    return supertest(app)
      .get('/me')
      .set('Origin', TEST_ORIGIN)
      .set('Cookie', player.cookie)
      .set('User-Agent', userAgent);
  }

  it('below the minimum → 426 with the minimum and the download link', async () => {
    const res = await meWithCookie(UA('1.8.9'));
    expect(res.status).toBe(426);
    expect(res.body.error).toMatchObject({
      code: 'UPGRADE_REQUIRED',
      details: { minVersion: '1.9.0', downloadUrl: DOWNLOAD_URL },
    });
  });

  it("also on sign-in (better-auth's routes), before any session exists", async () => {
    const res = await supertest(app)
      .post('/api/auth/sign-in/username')
      .set('Origin', TEST_ORIGIN)
      .set('User-Agent', UA('1.0.0-debug'))
      .send({ username: 'someone', password: 'whatever' });
    expect(res.status).toBe(426);
    expect(res.body.error.code).toBe('UPGRADE_REQUIRED');
  });

  it('at or above the minimum → served with the cookie, like the website', async () => {
    const res = await meWithCookie(UA('1.9.0'));
    expect(res.status).toBe(200);
    expect(res.body.user).toBeDefined();
  });

  it('it is NOT a token client: login answers with cookies, never tokens in the body', async () => {
    const account = { username: 'cookie_app_user', password: 'a-long-password' };
    const email = 'cookie_app_user@example.com';
    const post = (path: string, body: object) =>
      supertest(app)
        .post(`/api/auth${path}`)
        .set('Origin', TEST_ORIGIN)
        .set('User-Agent', UA('2.0.0'))
        .send(body);
    await post('/sign-up/email', { ...account, email, name: account.username }).expect(200);
    await markEmailVerified(email);

    const login = await post('/sign-in/username', account);

    expect(login.status).toBe(200);
    expect(login.body.tokens).toBeUndefined();
    expect(login.body.token).toBeUndefined();
    expect(String(login.headers['set-cookie'])).toContain('qc.session_token=');
  });

  it('a browser User-Agent is never affected', async () => {
    expect(
      (await meWithCookie('Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0 Safari/537.36')).status,
    ).toBe(200);
  });
});
