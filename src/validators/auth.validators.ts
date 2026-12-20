/**
 * Input rules for /auth. Values are trimmed and lowercased first, so "Prakash" and "prakash"
 * are the same account.
 */
import { z } from 'zod';
import { MAX_PASSWORD_BYTES } from '../lib/auth/password.js';

// name@domain.ending, e.g. dan@gmail.com. "dan@1" is not an email (no ending).
const EMAIL = /^[a-z0-9!#$%&'*+/=?^_`{|}~.-]+@(?:[a-z0-9-]+\.)+[a-z]{2,}$/;

// Letters, numbers and special characters; no spaces. (! to ~ = every visible ASCII character)
const USERNAME = /^[!-~]+$/;

const isEmail = (value: string) => EMAIL.test(value);

const username = z
  .string()
  .trim()
  .toLowerCase()
  .min(3, 'Username must be at least 3 characters')
  .max(30, 'Username must be at most 30 characters')
  .regex(USERNAME, 'Username may contain letters, numbers and special characters, but no spaces')
  // Otherwise someone could take another person's email as their username.
  .refine((value) => !isEmail(value), 'Username cannot be an email address');

const email = z
  .string()
  .trim()
  .toLowerCase()
  .max(254, 'Email must be at most 254 characters')
  .regex(EMAIL, 'Must be a valid email');

// bcrypt uses only the first 72 bytes: 72 letters, digits or symbols, fewer for other alphabets.
const password = z
  .string()
  .refine(
    (value) => Buffer.byteLength(value) <= MAX_PASSWORD_BYTES,
    'Password is too long (at most 72 characters)',
  );

export const signupSchema = z.object({
  username,
  email,
  password: password.min(8, 'Password must be at least 8 characters'),
});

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
