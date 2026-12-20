/** WebSocket tickets (GitHub issue #99): single-use, 30 s, one player and one game, limited. */
import { beforeEach, describe, expect, it } from '@jest/globals';
import {
  MAX_TICKETS_PER_MINUTE,
  MAX_TICKETS_PER_PLAYER,
  TICKET_TTL_MS,
  clearTickets,
  consumeTicket,
  issueTicket,
} from '../../../src/services/ws-tickets.service.js';
import { TooManyRequestsError } from '../../../src/lib/errors/index.js';

const alice = { playerId: 'u-alice', name: 'alice' };
const bob = { playerId: 'u-bob', name: 'bob' };
const NOW = 1_800_000_000_000;
const SESSION_END = NOW + 15 * 60_000;

beforeEach(clearTickets);

describe('ws tickets', () => {
  it('a ticket connects its player to its game once', () => {
    const { ticket } = issueTicket(alice, 'GAME0001', SESSION_END, NOW);
    expect(consumeTicket(ticket, 'GAME0001', NOW + 1)).toEqual({
      player: alice,
      sessionExpiresAt: SESSION_END,
    });
    expect(consumeTicket(ticket, 'GAME0001', NOW + 2)).toBeUndefined();
  });

  it('is refused after 30 s, for another game, or when made up', () => {
    const late = issueTicket(alice, 'GAME0001', SESSION_END, NOW).ticket;
    expect(consumeTicket(late, 'GAME0001', NOW + TICKET_TTL_MS)).toBeUndefined();

    const other = issueTicket(alice, 'GAME0001', SESSION_END, NOW).ticket;
    expect(consumeTicket(other, 'GAME0002', NOW)).toBeUndefined();
    // A ticket tried on the wrong game is used up: no second guess.
    expect(consumeTicket(other, 'GAME0001', NOW)).toBeUndefined();

    expect(consumeTicket('0'.repeat(32), 'GAME0001', NOW)).toBeUndefined();
    expect(consumeTicket('not a ticket', 'GAME0001', NOW)).toBeUndefined();
  });

  it('tickets are random and unique', () => {
    const seen = new Set<string>();
    for (let i = 0; i < 10; i++)
      seen.add(issueTicket(bob, 'GAME0001', SESSION_END, NOW + i * 61_000).ticket);
    expect(seen.size).toBe(10);
  });

  it(`at most ${MAX_TICKETS_PER_PLAYER} unused tickets per player; expired ones don't count`, () => {
    for (let i = 0; i < MAX_TICKETS_PER_PLAYER; i++)
      issueTicket(alice, 'GAME0001', SESSION_END, NOW);
    expect(() => issueTicket(alice, 'GAME0001', SESSION_END, NOW)).toThrow(TooManyRequestsError);
    // Another player is not affected.
    expect(() => issueTicket(bob, 'GAME0001', SESSION_END, NOW)).not.toThrow();
    // Once they expire (and the minute is over), alice can ask again.
    expect(() => issueTicket(alice, 'GAME0001', SESSION_END, NOW + 61_000)).not.toThrow();
  });

  it(`at most ${MAX_TICKETS_PER_MINUTE} requests a minute, even when the tickets are used`, () => {
    for (let i = 0; i < MAX_TICKETS_PER_MINUTE; i++) {
      const { ticket } = issueTicket(alice, 'GAME0001', SESSION_END, NOW + i);
      consumeTicket(ticket, 'GAME0001', NOW + i);
    }
    expect(() => issueTicket(alice, 'GAME0001', SESSION_END, NOW + 100)).toThrow(
      TooManyRequestsError,
    );
    expect(() => issueTicket(alice, 'GAME0001', SESSION_END, NOW + 60_001)).not.toThrow();
  });
});
