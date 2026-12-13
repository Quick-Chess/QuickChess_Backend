/**
 * Health checks.
 *
 *   GET /health        is the server running?
 *   GET /health/ready  can it serve requests? 503 when the database can't be reached.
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
