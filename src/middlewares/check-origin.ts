/**
 * CSRF protection: a request that changes something (POST, DELETE, ...) must come from an
 * allowed page (see lib/auth/allowed-origins.ts). Otherwise → 403 FORBIDDEN_ORIGIN.
 *
 * Reading requests (GET, HEAD, OPTIONS) pass: CORS already stops other pages from reading
 * the answers, and they change nothing.
 */
import type { RequestHandler } from 'express';
import { isAllowedOrigin } from '../lib/auth/allowed-origins.js';
import { ForbiddenError } from '../lib/errors/index.js';

const SAFE_METHODS = new Set(['GET', 'HEAD', 'OPTIONS']);

export const checkOrigin: RequestHandler = (req, _res, next) => {
  if (!SAFE_METHODS.has(req.method) && !isAllowedOrigin(req.headers.origin, req.headers.host)) {
    throw new ForbiddenError('Requests from this site are not allowed', {
      code: 'FORBIDDEN_ORIGIN',
    });
  }
  next();
};
