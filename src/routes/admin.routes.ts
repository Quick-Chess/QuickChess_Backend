import { Router } from 'express';
import {
  banUser,
  endUserSessions,
  getBotGameStats,
  getLiveStats,
  getLogsSummary,
  getSession,
  listLogs,
  listUsers,
  unbanUser,
} from '../controllers/admin.controller.js';
import { requireAdmin } from '../middlewares/require-admin.js';

/**
 * The admin API (GitHub issue #133), for the admin area of the website (frontend #153). Every
 * route needs an admin's session (requireAdmin: 401 ADMIN_LOGIN_REQUIRED, 403 NOT_AN_ADMIN).
 * Signing in and out: better-auth (/api/auth), like players.
 */
export const adminRoutes: Router = Router();

adminRoutes.use(requireAdmin);

adminRoutes.get('/session', getSession); // who is signed in: { username, role }
adminRoutes.get('/live', getLiveStats); // games and players right now
adminRoutes.get('/bots', getBotGameStats); // saved bot games over 7 or 30 days (#95)
adminRoutes.get('/logs', listLogs); // log entries, by page
adminRoutes.get('/logs/summary', getLogsSummary); // numbers and charts
adminRoutes.get('/users', listUsers); // accounts, newest first, by page
adminRoutes.post('/users/:username/ban', banUser); // ban: they can't sign in; signed out
adminRoutes.post('/users/:username/unban', unbanUser); // lift the ban
adminRoutes.post('/users/:username/end-sessions', endUserSessions); // sign them out everywhere
