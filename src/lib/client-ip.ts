/**
 * The client's IP address behind proxies (GitHub issue #6), for the one request Express doesn't
 * handle: the WebSocket's upgrade request. HTTP routes use `req.ip`, which Express works out the
 * same way from `app.set('trust proxy', TRUST_PROXY_HOPS)` (app.ts); a test checks the two agree.
 *
 * Each proxy appends the address it received the request from to X-Forwarded-For. So, nearest
 * first, the addresses are: the one connected to this server (nginx in production), then the
 * header's entries from right to left. The client is `trustedHops` steps back. A shorter list
 * gives its last address (the header's leftmost entry), as Express does. Entries further left
 * than that are whatever the client itself sent, and are never used.
 */
import type { IncomingMessage } from 'node:http';

export function getClientIp(req: IncomingMessage, trustedHops: number): string | undefined {
  // Node joins repeated X-Forwarded-For headers into one string; its type also allows a list.
  const header = req.headers['x-forwarded-for'] ?? '';
  const forwarded = (Array.isArray(header) ? header.join(',') : header)
    .split(/[\s,]+/)
    .filter(Boolean)
    .reverse();
  const addresses = [req.socket.remoteAddress, ...forwarded];
  return addresses[Math.min(trustedHops, addresses.length - 1)];
}
