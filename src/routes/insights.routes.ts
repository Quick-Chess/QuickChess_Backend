import { Router } from 'express';
import { getInsightsSummary, getInsightsTrends } from '../controllers/insights.controller.js';
import { limitRequests } from '../middlewares/limit-requests.js';
import { requirePlayer } from '../middlewares/require-player.js';

/**
 * How QuickChess is doing (GitHub issue #106), for every logged-in player: counts and timings,
 * never another player's name or id. The page refreshes every ~15 s; 30 a minute leaves room.
 * The sign-in guard is on the router (GitHub issue #188), so a route added later is never public.
 */
export const insightsRoutes: Router = Router();

insightsRoutes.use(requirePlayer);

// One count for both routes (GitHub issue #189).
const limit = limitRequests({ limit: 30, windowMs: 60_000, key: 'player' });

insightsRoutes.get('/summary', limit, getInsightsSummary); // the numbers now
insightsRoutes.get('/trends', limit, getInsightsTrends); // over 24 h / 7 d / 30 d
