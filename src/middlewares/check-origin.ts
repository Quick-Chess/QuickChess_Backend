/**
 * CSRF protection: a request that changes something (POST, DELETE, ...) must come from an
 * allowed page (see lib/auth/allowed-origins.ts). Otherwise → 403 FORBIDDEN_ORIGIN.
 *
 * Reading requests (GET, HEAD, OPTIONS) pass: CORS already stops other pages from reading
 * the answers, and they change nothing.
 *
 * App requests pass too (GitHub issue #99): they carry the X-QuickChess-Client header and no
 * session cookie. CSRF works by making a browser send its cookies to us from another site; a
 * request without cookies has nothing to abuse, and the custom header can't be sent from
 * another site without passing CORS first.
 */
import type { RequestHandler } from 'express';
import { CLIENT_HEADER } from '../lib/auth/app-client.js';
import { isAllowedOrigin } from '../lib/auth/allowed-origins.js';
import { readSessionTokens } from '../lib/auth/session-cookies.js';
import { ForbiddenError } from '../lib/errors/index.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export const checkOrigin: RequestHandler = (req, _res, next) => {
  if (SAFE_METHODS.has(req.method) || isAppRequestWithoutCookies(req.headers)) return next();
  if (!isAllowedOrigin(req.headers.origin, req.headers.host)) {
    throw new ForbiddenError('Requests from this site are not allowed', {
      code: 'FORBIDDEN_ORIGIN',
    });
  }
  next();
};

function isAppRequestWithoutCookies(headers: {
  cookie?: string;
  [name: string]: unknown;
}): boolean {
  if (!headers[CLIENT_HEADER]) return false;
  const cookies = readSessionTokens(headers.cookie);
  return !cookies.access && !cookies.refresh;
}
