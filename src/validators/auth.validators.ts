/**
 * Input rules for /auth and for better-auth's sign-up (src/auth/auth.ts, GitHub issue #130).
 * Values are trimmed and lowercased first, so "Prakash" and "prakash" are the same account.
 */
import { z } from 'zod';
import { MAX_PASSWORD_BYTES } from '../lib/auth/password.js';

// name@domain.ending, e.g. dan@gmail.com. "dan@1" is not an email (no ending).
const EMAIL = /^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+@(?:[a-z0-9-]+\.)+[a-z]{2,}$/;

// Letters, numbers and special characters; no spaces. (! to ~ = every visible ASCII character)
const USERNAME = /^[!-~]+$/;

const isEmail = (value: string) => EMAIL.test(value);

/**
 * Usernames players can't choose (GitHub issue #130): names that look official or like the
 * system, so nobody can pass as staff, and names kept for features (guest play). Checked on the
 * lowercase username, at sign-up only: admin accounts (#133) are created by a script and may use
 * them. Each line is one rule.
 */
export const RESERVED_USERNAMES: readonly RegExp[] = [
  /^guest/, // guest, guest_123, guest-1 (kept for guest play)
  /^anon(ymous)?([^a-z]|$)/, // anon, anonymous, anon_5 (but not "anonymousfan")
  /^(admin|administrator|root|superuser|sysadmin)/, // admin, admin1, root_x
  /^(system|support|help|moderator|mod|staff|official|team)$/,
  /quickchess/, // anywhere: quickchess, the_quickchess_team
  /^(null|undefined|none|nil|me|you)$/, // look like "no user" in code or logs
  /^(api|auth|login|logout|signup|settings|lobby|game|games|account)$/, // app paths
];

/** Whether a (lowercase) username is reserved: see RESERVED_USERNAMES. */
export function isReservedUsername(username: string): boolean {
  return RESERVED_USERNAMES.some((rule) => rule.test(username));
}

const username = z
  .string()
  .trim()
  .toLowerCase()
  .min(3, 'Username must be at least 3 characters')
  .max(30, 'Username must be at most 30 characters')
  .regex(USERNAME, 'Username may contain letters, numbers and special characters, but no spaces')
  // Otherwise someone could take another person's email as their username.
  .refine((value) => !isEmail(value), 'Username cannot be an email address');

/** Whether bcrypt would use all of `value` (see MAX_PASSWORD_BYTES). */
export function fitsPasswordLimit(value: string): boolean {
  return Buffer.byteLength(value) <= MAX_PASSWORD_BYTES;
}
export const PASSWORD_TOO_LONG =
  'Password is too long (at most 72 characters, fewer in some alphabets)';

const email = z
  .string()
  .trim()
  .toLowerCase()
  .max(254, 'Email must be at most 254 characters')
  .regex(EMAIL, 'Must be a valid email');

// bcrypt uses only the first 72 bytes: 72 letters, digits or symbols, fewer for other alphabets.
const password = z.string().refine(fitsPasswordLimit, PASSWORD_TOO_LONG);

export const signupSchema = z.object({
  username,
  email,
  password: password.min(8, 'Password must be at least 8 characters'),
});

/**
 * A player signing up through better-auth (src/auth/auth.ts, GitHub issue #130): the same rules,
 * and the username may not be reserved. (Not used by the admin script, which may use them.)
 */
export const playerSignupSchema = signupSchema.extend({
  username: username.refine((value) => !isReservedUsername(value), 'This username is reserved'),
});

/** A (trimmed, lowercase) username's characters: visible ASCII, and not an email address. */
export function hasUsernameFormat(value: string): boolean {
  return USERNAME.test(value) && !isEmail(value);
}

/** `login` = username or email. */
export const loginSchema = z.object({
  login: z
    .string()
    .trim()
    .toLowerCase()
    .min(1, 'Enter your username or email')
    .max(254, 'Enter a valid username or email')
    .refine((v) => isEmail(v) || USERNAME.test(v), 'Enter a valid username or email'),
  password: password.min(1, 'Enter your password'),
});

/**
 * The apps' refresh token, sent in the body (GitHub issue #99): they have no cookies. A JWT:
 * three base64url parts. Its signature and expiry are checked by the service.
 */
export const appRefreshSchema = z.object({
  refreshToken: z
    .string()
    .max(2000, 'Refresh token is too long')
    .regex(/^[\w-]+\.[\w-]+\.[\w-]+$/, 'Must be a refresh token'),
});
