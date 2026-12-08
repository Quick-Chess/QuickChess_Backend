/**
 * Health checks — questions that hosting platforms, Docker and load balancers ask.
 *
 *   GET /health        "Are you alive?"  → if not, the platform RESTARTS the app.
 *   GET /health/ready  "Are you ready to serve?" → 503 means "send no traffic to me for now":
 *                      the database can't be reached (restarting the app wouldn't help).
 */
import type { RequestHandler } from 'express';
import { checkDatabaseConnection } from '../db/client.js';

/**
 * How long the readiness check waits for the database. Platforms usually give up on a health
 * check after a few seconds; answering 503 before that is clearer than timing out.
 */
const READINESS_DB_TIMEOUT_MS = 2_500;

/** GET /health → 200 { status: 'ok', uptimeSeconds } */
export const getHealth: RequestHandler = (_req, res) => {
  res.json({ status: 'ok', uptimeSeconds: Math.round(process.uptime()) });
};

/** GET /health/ready → 200 { status: 'ready' }, or 503 if the database doesn't answer in time */
export const getReadiness: RequestHandler = async (_req, res) => {
  try {
    await checkDatabaseConnection(READINESS_DB_TIMEOUT_MS);
  } catch {
    res.status(503).json({ status: 'unavailable', reason: 'database unreachable' });
    return;
  }
  res.json({ status: 'ready' });
};
