/** The Insights page (GitHub issue #106): how QuickChess is doing. Logged-in players only. */
import type { RequestHandler } from 'express';
import { getSummary, getTrends } from '../services/insights/insights.service.js';
import { trendsQuerySchema } from '../validators/insights.validators.js';

/** GET /insights/summary → 200: the numbers right now (cached ~10 s) */
export const getInsightsSummaryHandler: RequestHandler = async (_req, res) => {
  res.setHeader('Cache-Control', 'private, max-age=10');
  res.json(await getSummary());
};

/** GET /insights/trends?range=24h|7d|30d&utcOffset=330 → 200: series over the range (cached ~60 s) */
export const getInsightsTrendsHandler: RequestHandler = async (req, res) => {
  const { range, utcOffset } = trendsQuerySchema.parse(req.query);
  res.setHeader('Cache-Control', 'private, max-age=60');
  res.json(await getTrends(range, utcOffset));
};
