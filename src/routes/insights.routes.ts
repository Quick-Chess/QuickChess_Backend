import { Router } from 'express';
import { getInsightsSummary, getInsightsTrends } from '../controllers/insights.controller.js';
import { limitPerPlayer } from '../middlewares/limit-per-player.js';
import { requirePlayer } from '../middlewares/require-player.js';

/**
 * How QuickChess is doing (GitHub issue #106), for every logged-in player: counts and timings,
 * never another player's name or id. The page refreshes every ~15 s; 30 a minute leaves room.
 */
export const insightsRoutes: Router = Router();

const limit = limitPerPlayer({ limit: 30, windowMs: 60_000 });

insightsRoutes.get('/summary', requirePlayer, limit, getInsightsSummary); // the numbers now
insightsRoutes.get('/trends', requirePlayer, limit, getInsightsTrends); // over 24 h / 7 d / 30 d
