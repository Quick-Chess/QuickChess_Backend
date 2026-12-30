import { Router } from 'express';
import {
  banUserHandler,
  endUserSessionsHandler,
  getBotGameStatsHandler,
  getLiveStatsHandler,
  getLogsSummaryHandler,
  getSessionHandler,
  listLogsHandler,
  listUsersHandler,
  sendTestEmailHandler,
  unbanUserHandler,
} from '../controllers/admin.controller.js';
import { requireAdmin } from '../middlewares/require-admin.js';

/**
 * The admin API (GitHub issue #133), for the admin area of the website (frontend #153). Every
 * route needs an admin's session (requireAdmin: 401 ADMIN_LOGIN_REQUIRED, 403 NOT_AN_ADMIN).
 * Signing in and out: better-auth (/api/auth), like players.
 */
export const adminRouter: Router = Router();

adminRouter.use(requireAdmin);

adminRouter.get('/session', getSessionHandler); // who is signed in: { username, role }
adminRouter.get('/live', getLiveStatsHandler); // games and players right now
adminRouter.get('/bots', getBotGameStatsHandler); // saved bot games over 7 or 30 days (#95)
adminRouter.get('/logs', listLogsHandler); // log entries, by page
adminRouter.get('/logs/summary', getLogsSummaryHandler); // numbers and charts
adminRouter.post('/test-email', sendTestEmailHandler); // send one email, to check the SES settings (#134)
adminRouter.get('/users', listUsersHandler); // accounts, newest first, by page
adminRouter.post('/users/:username/ban', banUserHandler); // ban: they can't sign in; signed out
adminRouter.post('/users/:username/unban', unbanUserHandler); // lift the ban
adminRouter.post('/users/:username/end-sessions', endUserSessionsHandler); // sign them out everywhere
