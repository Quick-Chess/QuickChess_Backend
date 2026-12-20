/**
 * Which web pages may use the backend with the player's session cookie.
 *
 * A browser sends the session cookie automatically, so a request could come from a page the
 * player didn't mean to use (CSRF). Browsers say which page made a request in the `Origin`
 * header ("https://chess.example.com"); this is the one rule for checking it, used by
 *   - CORS (app.ts): which other origins may call the API and read the answer
 *   - checkOrigin (middlewares/check-origin.ts): requests that change something
 *   - the WebSocket server: every connection request (CORS does not cover WebSockets)
 *
 * Allowed:
 *   - an origin listed in CORS_ORIGINS (the frontend)
 *   - the backend's own origin (pages it serves itself: the admin dashboard)
 * Anything else is refused, including a request without an Origin header: browsers always
 * send one on the requests checked here.
 */
import { env } from '../../config/env.js';

export function isAllowedOrigin(origin: string | undefined, host: string | undefined): boolean {
  if (!origin) return false;
  if (host && getHostOf(origin) === host) return true;
  return env.CORS_ORIGINS.includes(origin);
}

/**
 * The mobile apps' pages (APP_ORIGINS, GitHub issue #99). They use tokens, never cookies: CORS
 * lets them call the API without credentials, and the WebSocket accepts them only with a ticket.
 */
export function isAppOrigin(origin: string | undefined): boolean {
  return origin !== undefined && env.APP_ORIGINS.includes(origin);
}

/** "https://chess.example.com" → "chess.example.com" (undefined if not a URL, e.g. "null"). */
function getHostOf(origin: string): string | undefined {
  try {
    return new URL(origin).host;
  } catch {
    return undefined;
  }
}
