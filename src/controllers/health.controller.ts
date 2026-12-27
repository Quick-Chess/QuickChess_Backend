/**
 * Health checks.
 *
 *   GET /health        is the server running?
 *   GET /health/ready  can it serve requests? 503 when the database can't be reached. Also the
 *                      engine's state (#95): bot games only, so it never makes this 503.
 */
import type { RequestHandler } from 'express';
import { checkDatabaseConnection } from '../db/client.js';
import { getEngineStatus } from '../engine/index.js';
import { areBotGamesOn } from '../services/bots.service.js';

/**
 * How long the readiness check waits for the database. Platforms usually give up on a health
 * check after a few seconds; answering 503 before that is clearer than timing out.
 */
const READINESS_DB_TIMEOUT_MS = 2_500;

/** GET /health → 200 { status: 'ok', uptimeSeconds } */
export const getHealthHandler: RequestHandler = (_req, res) => {
  res.json({ status: 'ok', uptimeSeconds: Math.round(process.uptime()) });
};

/**
 * GET /health/ready → 200 { status: 'ready', engine, engineVersion }, or 503 if the database
 * doesn't answer in time. `engine`: 'off' (BOT_GAMES_ENABLED=false), 'ready', 'degraded' (it
 * restarted in the last minute) or 'unavailable' (bot creation answers BOT_UNAVAILABLE). Games
 * between people don't need the engine, so the server stays ready whatever it says.
 */
export const getReadinessHandler: RequestHandler = async (_req, res) => {
  try {
    await checkDatabaseConnection(READINESS_DB_TIMEOUT_MS);
  } catch {
    res.status(503).json({ status: 'unavailable', reason: 'database unreachable' });
    return;
  }
  res.json({ status: 'ready', ...readEngine() });
};

function readEngine(): { engine: string; engineVersion: string | null } {
  if (!areBotGamesOn()) return { engine: 'off', engineVersion: null };
  const status = getEngineStatus();
  return { engine: status.state, engineVersion: status.info?.name ?? null };
}
