/**
 * Guests: "play as guest" (POST /guests) and "who am I?" with a guest token (GET /me).
 */
import { beforeEach, describe, expect, it } from '@jest/globals';
import request from 'supertest';
import { createApp } from '../../../src/app.js';
import { readBearerToken } from '../../../src/middlewares/require-player.js';
import { clearGuests } from '../../../src/services/guests.service.js';

const app = createApp();

beforeEach(() => {
  clearGuests();
});

describe('POST /guests', () => {
  it('creates a guest with an id, a display name and a secret token', async () => {
    const res = await request(app).post('/guests');

    expect(res.status).toBe(201);
    expect(res.body).toEqual({
      guestId: expect.any(String),
      name: expect.stringMatching(/^Guest-\d{4}$/),
      createdAt: expect.any(String),
      token: expect.any(String),
    });
    expect(res.body.token.length).toBeGreaterThanOrEqual(40);
  });

  it('gives every guest a different id and token', async () => {
    const first = await request(app).post('/guests');
    const second = await request(app).post('/guests');

    expect(first.body.guestId).not.toBe(second.body.guestId);
    expect(first.body.token).not.toBe(second.body.token);
  });
});

describe('GET /me with a guest token', () => {
  it('returns the guest for a valid token, without the token', async () => {
    const created = await request(app).post('/guests');

    const res = await request(app).get('/me').set('Authorization', `Bearer ${created.body.token}`);

    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      kind: 'guest',
      guest: {
        guestId: created.body.guestId,
        name: created.body.name,
        createdAt: created.body.createdAt,
      },
    });
  });

  it('accepts "bearer" in any capitalisation', async () => {
    const created = await request(app).post('/guests');

    const res = await request(app).get('/me').set('Authorization', `bEaReR ${created.body.token}`);

    expect(res.status).toBe(200);
  });

  it('no Authorization header → 401 MISSING_TOKEN', async () => {
    const res = await request(app).get('/me');

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('MISSING_TOKEN');
  });

  it('unknown token (e.g. from before a server restart) → 401 INVALID_TOKEN', async () => {
    const res = await request(app).get('/me').set('Authorization', 'Bearer not-a-real-token');

    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('INVALID_TOKEN');
  });

  it('the old URLs are gone: /guests/me and /auth/me → 404', async () => {
    const created = await request(app).post('/guests');

    for (const url of ['/guests/me', '/auth/me']) {
      const res = await request(app).get(url).set('Authorization', `Bearer ${created.body.token}`);
      expect(res.status).toBe(404);
    }
  });
});

describe('readBearerToken', () => {
  it.each([
    [undefined, undefined],
    ['', undefined],
    ['Bearer', undefined],
    ['Bearer   ', undefined],
    ['Basic abc', undefined],
    ['Bearer abc', 'abc'],
    ['bearer abc ', 'abc'],
  ])('%j → %j', (header, expected) => {
    expect(readBearerToken(header)).toBe(expected);
  });
});
