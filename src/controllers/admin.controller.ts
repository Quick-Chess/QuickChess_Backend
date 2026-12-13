/** Admin controllers (HTTP layer): the dashboard (public/admin/). */
import type { RequestHandler } from 'express';
import { clearAdminCookie, setAdminCookie } from '../lib/auth/admin-cookie.js';
import { loginAdmin } from '../services/admin-auth.service.js';
import { getLiveGameStats } from '../services/games.service.js';
import { countPlayersInGames } from '../websocket/ws-server.js';
import * as logsDashboardService from '../services/logs-dashboard.service.js';
import { logFiltersSchema, logListSchema } from '../validators/admin.validators.js';
import { loginSchema } from '../validators/auth.validators.js';

/** POST /admin/login { login, password } → 204 + the admin cookie */
export const login: RequestHandler = async (req, res) => {
  setAdminCookie(res, await loginAdmin(loginSchema.parse(req.body)));
  res.status(204).end();
};

/** POST /admin/logout → 204: the admin cookie is removed */
export const logout: RequestHandler = (_req, res) => {
  clearAdminCookie(res);
  res.status(204).end();
};

/** GET /admin/logs?range&level&service&search&before&limit → 200 { entries, hasMore }, newest first */
export const listLogs: RequestHandler = async (req, res) => {
  const { before, limit, ...filters } = logListSchema.parse(req.query);
  res.json(await logsDashboardService.listLogs(filters, { before, limit }));
};

/** GET /admin/logs/summary?range&level&service&search → 200: the numbers and charts */
export const getLogsSummary: RequestHandler = async (req, res) => {
  res.json(await logsDashboardService.getLogsSummary(logFiltersSchema.parse(req.query)));
};

/** GET /admin/live → 200: games and players right now, from this server's memory */
export const getLiveStats: RequestHandler = (_req, res) => {
  res.json({
    serverStartedAt: new Date(Date.now() - process.uptime() * 1000),
    games: getLiveGameStats(),
    playersInGames: countPlayersInGames(),
  });
};
