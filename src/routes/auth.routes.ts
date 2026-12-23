import { Router } from 'express';
import { login, logout, refresh, signup } from '../controllers/auth.controller.js';

/**
 * The old account URLs, as thin wrappers around better-auth (GitHub issue #131): TEMPORARY, for
 * the frontend on main and app 1.0.13 until they call /api/auth themselves; removed in #161.
 * Who you are: GET /me.
 */
export const authRoutes: Router = Router();

authRoutes.post('/signup', signup); // create an account; sets the session cookie
authRoutes.post('/login', login); // username or email + password; sets the session cookie
authRoutes.post('/refresh', refresh); // nothing to renew any more: always 401
authRoutes.post('/logout', logout); // ends the session, removes the cookie
