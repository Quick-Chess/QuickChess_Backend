/** Protects admin routes: the request needs the cookie of a logged-in admin. Otherwise → 401. */
import type { RequestHandler } from 'express';
import { readAdminCookie } from '../lib/auth/admin-cookie.js';
import { UnauthorizedError } from '../lib/errors/index.js';
import { findAdmin } from '../services/admin-auth.service.js';

export const requireAdmin: RequestHandler = async (req, _res, next) => {
  const token = readAdminCookie(req.headers.cookie);
  if (!token || !(await findAdmin(token))) {
    throw new UnauthorizedError('Not logged in as an admin', { code: 'ADMIN_LOGIN_REQUIRED' });
  }
  next();
};
