/**
 * The minimum app version (GitHub issue #100). tests/setup-env.ts sets MIN_ANDROID_VERSION=1.9.0.
 */
import { describe, expect, it } from '@jest/globals';
import supertest from 'supertest';
import { createApp } from '../../../src/app.js';
import { createTestPlayer } from '../../support/players.js';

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
