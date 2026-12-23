/**
 * A simple limit per logged-in player: at most `limit` requests per `windowMs` on the routes it
 * protects, then 429 RATE_LIMITED until the window ends (GitHub issue #106, the Insights page;
 * the API-wide limits are issue #5). Put it after requirePlayer. In this server's memory.
 *
 *   router.get('/summary', requirePlayer, limitPerPlayer({ limit: 30, windowMs: 60_000 }), …)
 */
import type { RequestHandler } from 'express';
import { TooManyRequestsError } from '../lib/errors/index.js';
import { getPlayer } from './require-player.js';

export function limitPerPlayer({
  limit,
  windowMs,
  message = 'Too many requests: try again in a minute',
}: {
  limit: number;
  windowMs: number;
  /** The 429's message (the default suits a one-minute window). */
  message?: string;
}) {
  const windows = new Map<string, { startedAt: number; count: number }>();
  let lastPruneAt = 0;

  const middleware: RequestHandler = (_req, res, next) => {
    const now = Date.now();
    const { playerId } = getPlayer(res);
    if (now - lastPruneAt > windowMs) {
      lastPruneAt = now;
      for (const [id, window] of windows) {
        if (now - window.startedAt >= windowMs) windows.delete(id);
      }
    }
    let window = windows.get(playerId);
    if (!window || now - window.startedAt >= windowMs) {
      window = { startedAt: now, count: 0 };
      windows.set(playerId, window);
    }
    window.count++;
    if (window.count > limit) {
      res.setHeader('Retry-After', String(Math.ceil((window.startedAt + windowMs - now) / 1000)));
      throw new TooManyRequestsError(message);
    }
    next();
  };
  return middleware;
}
