/**
 * Admin controllers (HTTP layer): the admin API, for the admin area of the website (frontend
 * #153). Every route is behind requireAdmin. Signing in and out goes through better-auth
 * (/api/auth), like players (GitHub issue #133).
 */
import type { RequestHandler } from 'express';
import { getAdmin } from '../middlewares/require-admin.js';
import * as adminUsersService from '../services/admin-users.service.js';
import { readBotLiveStats } from '../services/bot-monitoring.js';
import { getPendingBotSearches } from '../services/bot-player.service.js';
import { getBotStats } from '../services/bot-stats.service.js';
import { getLiveGameStats } from '../services/games.service.js';
import { countPlayersInGames } from '../websocket/ws-server.js';
import { countAllSpectators } from '../services/spectator-counts.js';
import * as logsDashboardService from '../services/logs-dashboard.service.js';
import {
  banUserSchema,
  botStatsSchema,
  logFiltersSchema,
  logListSchema,
  userListSchema,
  usernameParamSchema,
} from '../validators/admin.validators.js';

/**
 * GET /admin/session → 200 { username, role }: the dashboard asks which screen to show. The
 * answer comes from requireAdmin: 401 (sign-in form), 403 NOT_AN_ADMIN (not an admin), or this.
 */
export const getSession: RequestHandler = (_req, res) => {
  res.json(getAdmin(res));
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
    /** People watching public games now (#201), each counted once per game. */
    spectators: countAllSpectators(),
    bots: readBotLiveStats(getPendingBotSearches()),
  });
};

/** GET /admin/bots?range=7d|30d&utcOffset → 200: saved bot games by opponent and per day (#95) */
export const getBotGameStats: RequestHandler = async (req, res) => {
  const { range, utcOffset } = botStatsSchema.parse(req.query);
  res.json(await getBotStats(range, utcOffset));
};

// ── Users (GitHub issue #133) ────────────────────────────────────────────────

/** GET /admin/users?search&page&pageSize → 200 { users, total, page, pageSize }, newest first */
export const listUsers: RequestHandler = async (req, res) => {
  res.json(await adminUsersService.listUsers(req.headers, userListSchema.parse(req.query)));
};

/** POST /admin/users/:username/ban { reason, days? } → 200 { user }: banned, signed out */
export const banUser: RequestHandler = async (req, res) => {
  const { username } = usernameParamSchema.parse(req.params);
  const user = await adminUsersService.banUser(
    req.headers,
    username,
    banUserSchema.parse(req.body),
  );
  res.json({ user });
};

/** POST /admin/users/:username/unban → 200 { user } */
export const unbanUser: RequestHandler = async (req, res) => {
  const { username } = usernameParamSchema.parse(req.params);
  res.json({ user: await adminUsersService.unbanUser(req.headers, username) });
};

/** POST /admin/users/:username/end-sessions → 204: signed out everywhere */
export const endUserSessions: RequestHandler = async (req, res) => {
  const { username } = usernameParamSchema.parse(req.params);
  await adminUsersService.endUserSessions(req.headers, username);
  res.status(204).end();
};
