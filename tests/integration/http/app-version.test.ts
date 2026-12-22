/**
 * The minimum app version (GitHub issue #100). tests/setup-env.ts sets MIN_ANDROID_VERSION=1.9.0.
 */
import { describe, expect, it } from '@jest/globals';
import supertest from 'supertest';
import { createApp } from '../../../src/app.js';
import { createTestPlayer } from '../../support/players.js';
import { TEST_ORIGIN } from '../../support/request.js';

const app = createApp();
const DOWNLOAD_URL =
  'https://github.com/Quick-Chess/QuickChess_Frontend/releases/latest/download/quickchess.apk';

async function meAs(client: string | undefined) {
  const player = await createTestPlayer();
  const req = supertest(app)
    .get('/me')
    .set('Origin', 'https://localhost')
    .set('Authorization', `Bearer ${player.cookie.replace('qc_access=', '')}`);
  return client ? req.set('X-QuickChess-Client', client) : req;
}

describe('minimum app version', () => {
  it('below the minimum → 426 UPGRADE_REQUIRED with the minimum and the download link', async () => {
    const res = await meAs('android/1.8.9');
    expect(res.status).toBe(426);
    expect(res.body.error).toMatchObject({
      code: 'UPGRADE_REQUIRED',
      details: { minVersion: '1.9.0', downloadUrl: DOWNLOAD_URL },
    });
  });

  it('also before logging in (login, signup) and for debug builds', async () => {
    const res = await supertest(app)
      .post('/auth/login')
      .set('Origin', 'https://localhost')
      .set('X-QuickChess-Client', 'android/1.2.0-debug')
      .send({ login: 'someone', password: 'whatever' });
    expect(res.status).toBe(426);
  });

  it.each(['android/1.9.0', 'android/1.10.0', 'android/2.0.0'])(
    '%s (equal or newer, numbers compared as numbers) → served',
    async (client) => {
      expect((await meAs(client)).status).toBe(200);
    },
  );

  it('websites (no client header) are never affected', async () => {
    expect((await meAs(undefined)).status).toBe(200);
  });

  it('GET /app/version is public and never 426, so an old app can find out', async () => {
    const res = await supertest(app)
      .get('/app/version')
      .set('X-QuickChess-Client', 'android/0.0.1');
    expect(res.status).toBe(200);
    expect(res.body).toEqual({ android: { minVersion: '1.9.0', latestUrl: DOWNLOAD_URL } });
  });

  it('/health is never 426', async () => {
    const res = await supertest(app).get('/health').set('X-QuickChess-Client', 'android/0.0.1');
    expect(res.status).toBe(200);
  });
});

/**
 * The cookie-based app (GitHub issue #145): its page has the website's origin, it signs in with
 * the website's cookies, and only its User-Agent says it is the app and which version.
 */
describe('minimum app version from the User-Agent (#145)', () => {
  const UA = (version: string) =>
    `Mozilla/5.0 (Linux; Android 14; wv) AppleWebKit/537.36 Chrome/131.0 Mobile Safari/537.36 QuickChessAndroid/${version}`;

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

  it('also on login, before any session exists', async () => {
    const res = await supertest(app)
      .post('/auth/login')
      .set('Origin', TEST_ORIGIN)
      .set('User-Agent', UA('1.0.0-debug'))
      .send({ login: 'someone', password: 'whatever' });
    expect(res.status).toBe(426);
  });

  it('at or above the minimum → served with the cookie, like the website', async () => {
    const res = await meWithCookie(UA('1.9.0'));
    expect(res.status).toBe(200);
    expect(res.body.user).toBeDefined();
  });

  it('it is NOT a token client: login answers with cookies, never tokens in the body', async () => {
    const signup = await supertest(app)
      .post('/auth/signup')
      .set('Origin', TEST_ORIGIN)
      .set('User-Agent', UA('2.0.0'))
      .send({
        username: 'cookie_app_user',
        email: 'cookie_app_user@example.com',
        password: 'a-long-password',
      });
    expect(signup.status).toBe(201);
    expect(signup.body.tokens).toBeUndefined();
    expect(String(signup.headers['set-cookie'])).toContain('qc_access=');
  });

  it('a browser User-Agent is never affected', async () => {
    expect(
      (await meWithCookie('Mozilla/5.0 (X11; Linux x86_64) Chrome/131.0 Safari/537.36')).status,
    ).toBe(200);
  });
});
