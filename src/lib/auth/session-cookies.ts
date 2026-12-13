/**
 * The session cookies: how the browser proves who it is.
 *
 *   qc_access   the user's access token   (kept for ACCESS_TOKEN_TTL)
 *   qc_refresh  the user's refresh token  (kept for REFRESH_TOKEN_TTL, restarted on every renewal)
 *
 * The browser sends them automatically with every request to the backend, including the
 * WebSocket connection request.
 *
 *   HttpOnly     → page JavaScript cannot read it, so an XSS bug cannot steal the token
 *   SameSite=Lax → other sites' pages don't get it sent with their requests (CSRF); the origin
 *                  check (allowed-origins.ts) also covers other subdomains of the same site
 *   Secure       → https only (browsers also accept it on http://localhost)
 *   Path=/       → sent with every backend path
 */
import { parseCookie } from 'cookie';
import type { CookieOptions, Response } from 'express';
import { ACCESS_TOKEN_TTL_MS, REFRESH_TOKEN_TTL_MS } from './tokens.js';

const ACCESS_COOKIE = 'qc_access';
const REFRESH_COOKIE = 'qc_refresh';

const baseOptions: CookieOptions = {
  httpOnly: true,
  sameSite: 'lax',
  secure: true,
  path: '/',
};

/** A user's new tokens (login, signup or renewal). */
export interface UserTokens {
  accessToken: string;
  refreshToken: string;
}

/** The tokens a request came with. */
export interface SessionTokens {
  access?: string;
  refresh?: string;
}

/** This browser is now this user. */
export function setUserCookies(res: Response, tokens: UserTokens): void {
  res.cookie(ACCESS_COOKIE, tokens.accessToken, { ...baseOptions, maxAge: ACCESS_TOKEN_TTL_MS });
  res.cookie(REFRESH_COOKIE, tokens.refreshToken, {
    ...baseOptions,
    maxAge: REFRESH_TOKEN_TTL_MS,
  });
}

/** This browser is now nobody (logout). */
export function clearSessionCookies(res: Response): void {
  res.clearCookie(ACCESS_COOKIE, baseOptions);
  res.clearCookie(REFRESH_COOKIE, baseOptions);
}

/** The tokens in a request's `Cookie` header. */
export function readSessionTokens(cookieHeader: string | undefined): SessionTokens {
  const cookies = parseCookie(cookieHeader ?? '');
  const access = cookies[ACCESS_COOKIE];
  const refresh = cookies[REFRESH_COOKIE];
  return { ...(access && { access }), ...(refresh && { refresh }) };
}
