/**
 * A request limit for our own routes (GitHub issue #189; better-auth limits its own routes, #5):
 * at most `limit` requests per `windowMs`, counted per IP address or per signed-in player, then
 * 429 RATE_LIMITED with Retry-After until the window ends. In this server's memory.
 *
 * Each call has its own counts: routes given the same middleware share one count, and
 * `router.use(limitRequests(…))` covers a whole router. `key: 'player'` goes after requirePlayer.
 *
 *   const limit = limitRequests({ limit: 30, windowMs: 60_000, key: 'player' });
 *   router.get('/summary', limit, …);
 *
 * Counts whose window is over are deleted once per window. There is no cap on how many are kept
 * (DECISIONS.md Step 99): a flood from many addresses is stopped in front of the backend.
 */
import type { RequestHandler } from 'express';
import { TooManyRequestsError } from '../lib/errors/index.js';
import { getPlayer } from './require-player.js';

export function limitRequests({
  limit,
  windowMs,
  key,
  message = 'Too many requests: try again in a minute',
}: {
  limit: number;
  windowMs: number;
  /** 'ip': `req.ip` (the client's address behind nginx, #6); 'player': the signed-in player. */
  key: 'ip' | 'player';
  /** The 429's message (the default suits a one-minute window). */
  message?: string;
}): RequestHandler {
  const windows = new Map<string, { startedAt: number; count: number }>();
  let lastCleanupAt = 0;

  return (req, res, next) => {
    const now = Date.now();
    const id = key === 'ip' ? (req.ip ?? '') : getPlayer(res).playerId;
    if (now - lastCleanupAt > windowMs) {
      lastCleanupAt = now;
      for (const [counted, window] of windows) {
        if (now - window.startedAt >= windowMs) windows.delete(counted);
      }
    }
    let window = windows.get(id);
    if (!window || now - window.startedAt >= windowMs) {
      window = { startedAt: now, count: 0 };
      windows.set(id, window);
    }
    window.count++;
    if (window.count > limit) {
      res.setHeader('Retry-After', String(Math.ceil((window.startedAt + windowMs - now) / 1000)));
      throw new TooManyRequestsError(message);
    }
    next();
  };
}
