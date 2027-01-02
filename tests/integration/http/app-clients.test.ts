/**
 * Clients other than the website's own page: CORS and CSRF for the website's origin, where the
 * Android app's page also runs (frontend #136), and the Home Screen app's header (#106).
 */
import { beforeEach, describe, expect, it, jest } from '@jest/globals';
import supertest from 'supertest';
import { createApp } from '../../../src/app.js';
import { gameManager } from '../../../src/services/game-manager.js';
import { clearUsers } from '../../support/memory-repositories.js';
import { createTestPlayer } from '../../support/players.js';
import { TEST_ORIGIN } from '../../support/request.js';
import { markEmailVerified } from '../../support/test-auth.js';

jest.setTimeout(20_000);

const app = createApp();

beforeEach(() => {
  clearUsers();
  gameManager.clear();
});

const alice = {
  username: 'alice_app',
  email: 'alice.app@example.com',
  password: 'correct horse',
  name: 'alice_app',
};

describe('login', () => {
  it('sets cookies and puts no tokens in the body', async () => {
    await supertest(app)
      .post('/api/auth/sign-up/email')
      .set('Origin', TEST_ORIGIN)
      .send(alice)
      .expect(200);
    await markEmailVerified(alice.email);

    const res = await supertest(app)
      .post('/api/auth/sign-in/username')
      .set('Origin', TEST_ORIGIN)
      .send({ username: alice.username, password: alice.password });
    expect(res.status).toBe(200);
    expect(res.body.tokens).toBeUndefined();
    expect(res.body.token).toBeUndefined();
    expect(res.headers['set-cookie']).toBeDefined();
  });
});

describe('CSRF and CORS', () => {
  it('a change from another site with the session cookie is refused (403)', async () => {
    const player = await createTestPlayer();
    const res = await supertest(app)
      .post('/games')
      .set('Origin', 'https://evil.example')
      .set('Cookie', player.cookie)
      .send({ color: 'white' });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('FORBIDDEN_ORIGIN');
  });

  it('preflight: the website is allowed WITH credentials; other sites not at all', async () => {
    const sitePreflight = await supertest(app)
      .options('/games')
      .set('Origin', TEST_ORIGIN)
      .set('Access-Control-Request-Method', 'POST');
    expect(sitePreflight.headers['access-control-allow-origin']).toBe(TEST_ORIGIN);
    expect(sitePreflight.headers['access-control-allow-credentials']).toBe('true');
    // Browsers may reuse the answer for 10 minutes (custom headers need a preflight, #106).
    expect(sitePreflight.headers['access-control-max-age']).toBe('600');

    const homeScreen = await supertest(app)
      .options('/me')
      .set('Origin', TEST_ORIGIN)
      .set('Access-Control-Request-Method', 'GET')
      .set('Access-Control-Request-Headers', 'x-quickchess-surface');
    expect(homeScreen.headers['access-control-allow-headers']).toBe('x-quickchess-surface');

    const other = await supertest(app)
      .options('/games')
      .set('Origin', 'https://evil.example')
      .set('Access-Control-Request-Method', 'POST');
    expect(other.headers['access-control-allow-origin']).toBeUndefined();
  });
});

// Only the session cookie makes a session (GitHub issues #131, #157): better-auth's bearer
// plugin is off, and sign-out never reads a token from the body.
describe('a session comes from the cookie only', () => {
  it('a Bearer header, even with a real session token, is not a session (401 MISSING_TOKEN)', async () => {
    const player = await createTestPlayer();
    const sessionToken = player.cookie.replace('qc.session_token=', '');
    const res = await supertest(app).get('/me').set('Authorization', `Bearer ${sessionToken}`);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('MISSING_TOKEN');
  });

  it('sign-out with the token in the body and no cookie ends nothing', async () => {
    const player = await createTestPlayer();
    const sessionToken = player.cookie.replace('qc.session_token=', '');

    const signOut = await supertest(app)
      .post('/api/auth/sign-out')
      .set('Origin', TEST_ORIGIN)
      .send({ token: sessionToken });
    expect(signOut.status).toBe(200);

    // The session is still there: the cookie still works.
    const me = await supertest(app).get('/me').set('Cookie', player.cookie);
    expect(me.status).toBe(200);
  });
});
