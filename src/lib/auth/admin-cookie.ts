/**
 * The admin's session cookie. Separate from the players' better-auth cookie (src/auth/auth.ts),
 * so the same browser can be logged in to the game and to the dashboard. Until admins move to
 * better-auth too (GitHub issue #133).
 *
 * Path=/admin: sent only with dashboard requests. SameSite=Strict: never sent from other sites.
 */
import { parseCookie } from 'cookie';
import type { CookieOptions, Response } from 'express';
import { ADMIN_TOKEN_TTL_MS } from './tokens.js';

const ADMIN_COOKIE = 'qc_admin';

const options: CookieOptions = {
  httpOnly: true,
  sameSite: 'strict',
  secure: true,
  path: '/admin',
};

export function setAdminCookie(res: Response, token: string): void {
  res.cookie(ADMIN_COOKIE, token, { ...options, maxAge: ADMIN_TOKEN_TTL_MS });
}

export function clearAdminCookie(res: Response): void {
  res.clearCookie(ADMIN_COOKIE, options);
}

/** The admin token in a request's `Cookie` header. */
export function readAdminCookie(cookieHeader: string | undefined): string | undefined {
  return parseCookie(cookieHeader ?? '')[ADMIN_COOKIE];
}
