import { fileURLToPath } from 'node:url';
import express, { Router } from 'express';
import {
  getLiveStats,
  getLogsSummary,
  listLogs,
  login,
  logout,
} from '../controllers/admin.controller.js';
import { requireAdmin } from '../middlewares/require-admin.js';

// public/ is next to src/ (and next to dist/, where this file runs from in production).
const DASHBOARD_FILES = fileURLToPath(new URL('../../public/admin', import.meta.url));

/** The admin dashboard. */
export const adminRoutes: Router = Router();

adminRoutes.post('/login', login); // username or email + password; sets the admin cookie
adminRoutes.post('/logout', logout);
adminRoutes.get('/logs', requireAdmin, listLogs); // log entries, by page
adminRoutes.get('/logs/summary', requireAdmin, getLogsSummary); // numbers and charts
adminRoutes.get('/live', requireAdmin, getLiveStats); // games and players right now
// The page itself is public: it contains no data, only the login form and the code.
adminRoutes.use(express.static(DASHBOARD_FILES));
