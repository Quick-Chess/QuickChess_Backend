/**
 * readPlayerSession (GitHub issue #131): the better-auth session behind a request's cookies, for
 * HTTP and the WebSocket. Runs on the tests' in-memory better-auth (tests/support/test-auth.ts).
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  getPlayerLogFields,
  NOT_SIGNED_IN,
  readPlayerSession,
  readSessionToken,
  SIGNED_IN_ELSEWHERE,
  whyNotSignedIn,
} from '../../../src/services/players.service.js';
import {
  clearSessionEndRecords,
  rememberReplacedSession,
} from '../../../src/services/session-events.js';
import { createTestPlayer } from '../../support/players.js';
import { clearUsers, storedSessions, testAuth } from '../../support/test-auth.js';

beforeEach(() => {
  clearUsers();
});

afterEach(() => {
  jest.useRealTimers();
});

const DAY_MS = 24 * 60 * 60 * 1000;

describe('readPlayerSession', () => {
  it('a valid session cookie → the player, the public user, the session id and its expiry', async () => {
    const alice = await createTestPlayer('alice');

    const session = await readPlayerSession({ cookie: alice.cookie });

    expect(session).toEqual({
      player: { playerId: alice.playerId, name: 'alice' },
      user: { username: 'alice', email: 'alice@example.com', createdAt: expect.anything() },
      sessionId: alice.sessionId,
      expiresAt: storedSessions()[0]!.expiresAt.getTime(),
      role: 'user', // the admin plugin's (#133)
      setCookies: expect.any(Array),
    });
    // (A Date from better-auth's module realm: expect.any(Date) can't recognise it.)
    expect(typeof session!.user.createdAt.getTime()).toBe('number');
    // The public user has no id.
    expect(Object.keys(session!.user)).not.toContain('id');
  });

  it('no cookie, a changed cookie, or an unknown session → undefined', async () => {
    const alice = await createTestPlayer('alice');

    expect(await readPlayerSession({})).toBeUndefined();
    expect(await readPlayerSession({ cookie: `${alice.cookie.slice(0, -3)}xyz` })).toBeUndefined();
    expect(
      await readPlayerSession({ cookie: 'qc.session_token=unknown.signature' }),
    ).toBeUndefined();
    // The old login's cookie means nothing now.
    expect(await readPlayerSession({ cookie: 'qc_access=a.b.c' })).toBeUndefined();
  });

  it('a session past its 7 days → undefined', async () => {
    const alice = await createTestPlayer('alice');
    // better-auth compares with new Date(): the whole clock is moved, not only Date.now.
    jest.useFakeTimers({ now: Date.now() + 7 * DAY_MS + 1_000 });

    expect(await readPlayerSession({ cookie: alice.cookie }, { fresh: true })).toBeUndefined();
  });

  it('a session deleted (signed out elsewhere) → undefined when read fresh', async () => {
    const alice = await createTestPlayer('alice');
    const context = await testAuth.$context;

    await context.internalAdapter.deleteUserSessions(alice.playerId);

    expect(await readPlayerSession({ cookie: alice.cookie }, { fresh: true })).toBeUndefined();
  });

  it('an HTTP read after 1 day renews the session: a later expiry and a new cookie to send', async () => {
    const alice = await createTestPlayer('alice');
    const first = await readPlayerSession({ cookie: alice.cookie });
    jest.useFakeTimers({ now: Date.now() + DAY_MS + 1_000 });

    const later = await readPlayerSession({ cookie: alice.cookie });

    expect(later!.expiresAt).toBeGreaterThan(first!.expiresAt);
    expect(later!.setCookies.some((cookie) => cookie.startsWith('qc.session_token='))).toBe(true);
  });

  // PR #163 review: a socket can't deliver the renewed cookie; renewing there would leave the
  // browser's cookie to run out early, and stop the next HTTP request from renewing.
  it('a WebSocket read (fresh) after 1 day never renews; the next HTTP read still does', async () => {
    const alice = await createTestPlayer('alice');
    const expiresAt = storedSessions()[0]!.expiresAt.getTime();
    jest.useFakeTimers({ now: Date.now() + DAY_MS + 1_000 });

    const socketRead = await readPlayerSession({ cookie: alice.cookie }, { fresh: true });

    expect(socketRead!.expiresAt).toBe(expiresAt);
    expect(socketRead!.setCookies.some((c) => c.startsWith('qc.session_token='))).toBe(false);
    expect(storedSessions()[0]!.expiresAt.getTime()).toBe(expiresAt);

    const httpRead = await readPlayerSession({ cookie: alice.cookie });
    expect(httpRead!.expiresAt).toBeGreaterThan(expiresAt);
    expect(httpRead!.setCookies.some((c) => c.startsWith('qc.session_token='))).toBe(true);
  });

  // requireAdmin (#133, #8): the database every time, but still renewed by use.
  it('uncached: a deleted session → undefined; after 1 day it is renewed', async () => {
    const alice = await createTestPlayer('alice');
    const expiresAt = storedSessions()[0]!.expiresAt.getTime();
    jest.useFakeTimers({ now: Date.now() + DAY_MS + 1_000 });

    const read = await readPlayerSession({ cookie: alice.cookie }, { uncached: true });
    expect(read!.expiresAt).toBeGreaterThan(expiresAt);
    expect(read!.setCookies.some((c) => c.startsWith('qc.session_token='))).toBe(true);

    const context = await testAuth.$context;
    await context.internalAdapter.deleteUserSessions(alice.playerId);
    expect(await readPlayerSession({ cookie: alice.cookie }, { uncached: true })).toBeUndefined();
  });
});

describe('NOT_SIGNED_IN and getPlayerLogFields', () => {
  it('one code for every "no session" case, and the log fields of a player', () => {
    expect(NOT_SIGNED_IN).toEqual({ code: 'MISSING_TOKEN', message: 'Not logged in' });
    expect(getPlayerLogFields({ playerId: 'u1', name: 'alice' })).toEqual({
      userId: 'u1',
      username: 'alice',
    });
  });
});

describe('readSessionToken', () => {
  it('the token of the signed session cookie, among other cookies', () => {
    expect(readSessionToken('a=1; qc.session_token=tok123.sig%3D%3D; b=2')).toBe('tok123');
  });

  it('none: no cookie, another cookie, no signature, broken encoding', () => {
    expect(readSessionToken(undefined)).toBeUndefined();
    expect(readSessionToken('qc.session_data=x.y')).toBeUndefined();
    expect(readSessionToken('qc.session_token=unsigned')).toBeUndefined();
    expect(readSessionToken('qc.session_token=%E0%A4%A.sig')).toBeUndefined();
  });
});

describe('whyNotSignedIn', () => {
  beforeEach(() => {
    clearSessionEndRecords();
  });

  it('SIGNED_IN_ELSEWHERE for a session a sign-in on another device replaced', () => {
    rememberReplacedSession('tok123', new Date(Date.now() + DAY_MS));

    expect(whyNotSignedIn({ cookie: 'qc.session_token=tok123.sig' })).toBe(SIGNED_IN_ELSEWHERE);
  });

  it('NOT_SIGNED_IN otherwise', () => {
    expect(whyNotSignedIn({})).toBe(NOT_SIGNED_IN);
    expect(whyNotSignedIn({ cookie: 'qc.session_token=other.sig' })).toBe(NOT_SIGNED_IN);
  });
});
