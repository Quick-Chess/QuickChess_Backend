/**
 * WebSocket tickets (GitHub issue #99): how an app opens a game connection without cookies.
 *
 * A browser can't put an Authorization header on a WebSocket request, and a token in the URL
 * would end up in proxy and server logs for its whole lifetime (15 minutes). So the app asks
 * for a ticket over HTTP (with its bearer token), then connects to /ws/games/<id>?ticket=<t>.
 *
 * A ticket is:
 *   - random: 128 bits (32 hex characters), unguessable
 *   - for one player and one game: useless for any other game
 *   - single-use: the first connection consumes it
 *   - short-lived: TICKET_TTL_MS (30 s), enough to connect, too short to be worth stealing
 *   - in memory only: like live games, a restart forgets them (the app just asks again)
 *
 * Limits per player: at most MAX_TICKETS_PER_PLAYER unused tickets at once, and at most
 * MAX_TICKETS_PER_MINUTE requests a minute (429 RATE_LIMITED), so a misbehaving app can't fill
 * the server's memory.
 */
import { randomBytes } from 'node:crypto';
import type { Player } from '../game/types.js';
import { TooManyRequestsError } from '../lib/errors/index.js';

export const TICKET_TTL_MS = 30_000;
export const MAX_TICKETS_PER_PLAYER = 20;
export const MAX_TICKETS_PER_MINUTE = 30;

const TICKET_PATTERN = /^[0-9a-f]{32}$/;

interface Ticket {
  player: Player;
  gameId: string;
  expiresAt: number;
  /** When the access token the ticket was bought with runs out: the connection closes then. */
  sessionExpiresAt: number;
}

const tickets = new Map<string, Ticket>();
/** Per player: when they asked for tickets in the last minute (ms since 1970). */
const recentRequests = new Map<string, number[]>();

export interface IssuedTicket {
  ticket: string;
  expiresAt: Date;
}

/**
 * A new ticket for this player and game. The caller has checked that the player has a seat in
 * the game. 429 RATE_LIMITED over the limits above.
 */
export function issueTicket(
  player: Player,
  gameId: string,
  sessionExpiresAt: number,
  now = Date.now(),
): IssuedTicket {
  removeExpired(now);

  const recent = (recentRequests.get(player.playerId) ?? []).filter((at) => now - at < 60_000);
  if (
    recent.length >= MAX_TICKETS_PER_MINUTE ||
    countTicketsOf(player.playerId) >= MAX_TICKETS_PER_PLAYER
  ) {
    throw new TooManyRequestsError('Too many connection tickets, try again in a minute');
  }
  recent.push(now);
  recentRequests.set(player.playerId, recent);

  const ticket = randomBytes(16).toString('hex');
  const expiresAt = now + TICKET_TTL_MS;
  tickets.set(ticket, { player, gameId, expiresAt, sessionExpiresAt });
  return { ticket, expiresAt: new Date(expiresAt) };
}

/**
 * Use a ticket to connect to a game: who it is for, or undefined if it is unknown, used,
 * expired, or for another game. Either way the ticket is gone afterwards.
 */
export function consumeTicket(
  ticket: string,
  gameId: string,
  now = Date.now(),
): { player: Player; sessionExpiresAt: number } | undefined {
  if (!TICKET_PATTERN.test(ticket)) return undefined;
  const found = tickets.get(ticket);
  tickets.delete(ticket);
  if (!found || found.expiresAt <= now || found.gameId !== gameId) return undefined;
  return { player: found.player, sessionExpiresAt: found.sessionExpiresAt };
}

/** Tests: forget every ticket and rate limit. */
export function clearTickets(): void {
  tickets.clear();
  recentRequests.clear();
}

function countTicketsOf(playerId: string): number {
  let count = 0;
  for (const ticket of tickets.values()) if (ticket.player.playerId === playerId) count++;
  return count;
}

function removeExpired(now: number): void {
  for (const [key, ticket] of tickets) if (ticket.expiresAt <= now) tickets.delete(key);
  for (const [playerId, times] of recentRequests) {
    if (times.every((at) => now - at >= 60_000)) recentRequests.delete(playerId);
  }
}
