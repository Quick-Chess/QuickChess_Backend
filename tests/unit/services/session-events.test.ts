/**
 * Session events (GitHub issue #131, PR #163): why each session ended, and which sessions a
 * sign-in on another device replaced (one device per account).
 */
import { afterEach, beforeEach, describe, expect, it, jest } from '@jest/globals';
import {
  announceSessionEnd,
  clearSessionEndRecords,
  emitSessionEnded,
  hashSessionToken,
  onSessionEnded,
  rememberReplacedSession,
  takeSessionEndReason,
  wasReplacedBySignInElsewhere,
  type EndedSession,
} from '../../../src/services/session-events.js';
import { moveClockBy } from '../../support/clock.js';

const HOUR_MS = 60 * 60 * 1000;
const inAnHour = () => new Date(Date.now() + HOUR_MS);
const anHourAgo = () => new Date(Date.now() - HOUR_MS);

beforeEach(() => {
  clearSessionEndRecords();
});

afterEach(() => {
  jest.useRealTimers();
});

describe('onSessionEnded', () => {
  it('passes each ended session to the listener until it stops listening', () => {
    const ended: EndedSession[] = [];
    const stop = onSessionEnded((session) => ended.push(session));
    const session: EndedSession = { userId: 'u1', sessionId: 's1', reason: 'signed_out' };

    emitSessionEnded(session);
    stop();
    emitSessionEnded({ ...session, sessionId: 's2' });

    expect(ended).toEqual([session]);
  });
});

describe('takeSessionEndReason', () => {
  it('the announced reason, once', () => {
    announceSessionEnd('token-1', 'signed_in_elsewhere');

    expect(takeSessionEndReason('token-1', inAnHour())).toBe('signed_in_elsewhere');
    expect(takeSessionEndReason('token-1', inAnHour())).toBe('ended');
  });

  it('nothing announced: expired if its end time has passed, otherwise ended', () => {
    expect(takeSessionEndReason('token-2', anHourAgo())).toBe('expired');
    expect(takeSessionEndReason('token-3', inAnHour())).toBe('ended');
  });

  it('each token keeps its own reason', () => {
    announceSessionEnd('a', 'signed_out');
    announceSessionEnd('b', 'signed_in_elsewhere');

    expect(takeSessionEndReason('b', inAnHour())).toBe('signed_in_elsewhere');
    expect(takeSessionEndReason('a', inAnHour())).toBe('signed_out');
  });

  it('a reason left unused for over a minute is dropped by the next announcement', () => {
    announceSessionEnd('old', 'signed_out');
    moveClockBy(61_000);
    announceSessionEnd('new', 'signed_out');

    expect(takeSessionEndReason('old', inAnHour())).toBe('ended');
    expect(takeSessionEndReason('new', inAnHour())).toBe('signed_out');
  });
});

describe('sessions replaced by a sign-in elsewhere', () => {
  it('remembered until the session would have run out', () => {
    rememberReplacedSession('replaced', inAnHour());

    expect(wasReplacedBySignInElsewhere('replaced')).toBe(true);
    expect(wasReplacedBySignInElsewhere('other')).toBe(false);
    moveClockBy(HOUR_MS + 1_000);
    expect(wasReplacedBySignInElsewhere('replaced')).toBe(false);
  });

  it('kept by hash, not by the token itself', () => {
    expect(hashSessionToken('abc')).not.toContain('abc');
    expect(hashSessionToken('abc')).toBe(hashSessionToken('abc'));
    expect(hashSessionToken('abc')).not.toBe(hashSessionToken('abd'));
  });
});
