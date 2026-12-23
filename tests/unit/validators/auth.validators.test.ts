/**
 * The sign-up rules better-auth uses (GitHub issue #130): reserved usernames, the username format
 * and the 72-byte password limit. (The /auth rules themselves are covered through HTTP in
 * tests/integration/http/auth.test.ts.)
 */
import { describe, expect, it } from '@jest/globals';
import {
  fitsPasswordLimit,
  hasUsernameFormat,
  isReservedUsername,
  playerSignupSchema,
  signupSchema,
} from '../../../src/validators/auth.validators.js';

const details = { email: 'dan@example.com', password: 'password123' };

describe('reserved usernames', () => {
  it.each([
    'guest',
    'guest_123',
    'guest-1',
    'guestbook', // every name starting with "guest" stays free for guest play
    'anon',
    'anonymous',
    'anon_5',
    'admin',
    'admin1',
    'administrator',
    'root',
    'root_x',
    'superuser',
    'sysadmin',
    'system',
    'support',
    'help',
    'moderator',
    'mod',
    'staff',
    'official',
    'team',
    'quickchess',
    'the_quickchess_team',
    'null',
    'undefined',
    'none',
    'nil',
    'me',
    'you',
    'api',
    'auth',
    'login',
    'logout',
    'signup',
    'settings',
    'lobby',
    'game',
    'games',
    'account',
  ])('%s is reserved', (name) => {
    expect(isReservedUsername(name)).toBe(true);
  });

  it.each([
    'dan',
    'dan-1',
    'anonymousfan', // "anon" only on its own or before a non-letter
    'anonfan',
    'teammate', // exact names: "team", "system", "game" … only on their own
    'systems',
    'gamer',
    'helper',
    'meghna',
    'chessadmin', // "admin" only at the start
    'my_guest', // "guest" only at the start
  ])('%s is allowed', (name) => {
    expect(isReservedUsername(name)).toBe(false);
  });

  it('player sign-up refuses them after lowercasing ("Guest_1", " ADMIN ")', () => {
    for (const username of ['Guest_1', ' ADMIN ', 'QuickChess']) {
      const result = playerSignupSchema.safeParse({ username, ...details });
      expect(result.success).toBe(false);
      expect(result.error?.issues[0]?.message).toBe('This username is reserved');
    }
  });

  it('the default admin’s rules (signupSchema, #133) still accept them', () => {
    expect(signupSchema.parse({ username: 'Admin', ...details }).username).toBe('admin');
  });

  it('player sign-up keeps every other rule, trims and lowercases', () => {
    expect(
      playerSignupSchema.parse({ username: ' Dan-1 ', ...details, email: 'Dan@X.com' }),
    ).toEqual({ username: 'dan-1', email: 'dan@x.com', password: 'password123' });
    expect(playerSignupSchema.safeParse({ username: 'dan@x.com', ...details }).success).toBe(false);
    expect(playerSignupSchema.safeParse({ username: 'da', ...details }).success).toBe(false);
    expect(
      playerSignupSchema.safeParse({ username: 'dan', ...details, password: 'short' }).success,
    ).toBe(false);
  });
});

describe('username format (better-auth’s username plugin)', () => {
  it('visible ASCII without spaces, as on /auth: symbols allowed', () => {
    for (const name of ['dan', 'dan-1', 'dan.k', 'd@n!', 'under_score']) {
      expect(hasUsernameFormat(name)).toBe(true);
    }
  });

  it('no spaces, no letters outside ASCII, not an email', () => {
    for (const name of ['dan k', 'dän', 'दान', 'dan@example.com']) {
      expect(hasUsernameFormat(name)).toBe(false);
    }
  });
});

describe('the 72-byte password limit', () => {
  it('counts bytes, not characters', () => {
    expect(fitsPasswordLimit('a'.repeat(72))).toBe(true);
    expect(fitsPasswordLimit('a'.repeat(73))).toBe(false);
    expect(fitsPasswordLimit('क'.repeat(24))).toBe(true); // 24 characters = 72 bytes
    expect(fitsPasswordLimit('क'.repeat(25))).toBe(false); // 25 characters = 75 bytes
    expect(fitsPasswordLimit('😀'.repeat(18))).toBe(true); // 4 bytes each
    expect(fitsPasswordLimit('😀'.repeat(19))).toBe(false);
  });
});
