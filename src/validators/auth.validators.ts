/**
 * Input rules for /auth. Values are trimmed and lowercased first, so "Prakash" and "prakash"
 * are the same account.
 */
import { z } from 'zod';

// Letters, numbers, _ . - only. No "@", so a username can never look like an email.
const username = z
  .string()
  .trim()
  .toLowerCase()
  .min(3, 'Username must be at least 3 characters')
  .max(30, 'Username must be at most 30 characters')
  .regex(/^[a-z0-9_.-]+$/, 'Username may only contain letters, numbers, _ . and -');

const email = z
  .string()
  .trim()
  .toLowerCase()
  .max(254, 'Email must be at most 254 characters')
  .pipe(z.email('Must be a valid email'));

// The max stops huge inputs from making bcrypt (which only uses the first 72 bytes) slow.
const password = z.string().max(200, 'Password must be at most 200 characters');

export const signupBody = z.object({
  username,
  email,
  password: password.min(8, 'Password must be at least 8 characters'),
});

/** `login` = username or email. Not format-checked: a wrong value simply matches nobody. */
export const loginBody = z.object({
  login: z.string().trim().toLowerCase().min(1, 'Enter your username or email').max(254),
  password: password.min(1, 'Enter your password'),
});
