/**
 * Guests service — players without an account.
 *
 * A guest gets:
 *   - guestId → public id, safe to show to other players (e.g. "your opponent is <id>")
 *   - name    → display name such as "Guest-4821" (not unique; only for showing on screen)
 *   - token   → SECRET. Proves "I am this guest". The browser stores it (sessionStorage) and
 *               sends it as `Authorization: Bearer <token>`. Never shown to other players.
 *
 * Storage is in memory: a server restart forgets every guest, and the browser then
 * simply creates a new one.
 */
import { randomBytes, randomInt, randomUUID } from 'node:crypto';

export interface Guest {
  guestId: string;
  name: string;
  createdAt: Date;
}

/** What POST /guests returns: the guest plus its secret token (shown only this once). */
export interface NewGuest extends Guest {
  token: string;
}

// token → guest (checking a token), and guestId → guest (GET /me).
const guestsByToken = new Map<string, Guest>();
const guestsById = new Map<string, Guest>();

/** Create a guest with a random display name and a secret token. */
export function createGuest(): NewGuest {
  const guest: Guest = {
    guestId: randomUUID(),
    name: `Guest-${randomInt(1000, 10000)}`, // 4 digits: 1000–9999
    createdAt: new Date(),
  };
  // 32 random bytes → impossible to guess, so nobody can pretend to be another guest.
  const token = randomBytes(32).toString('base64url');

  guestsByToken.set(token, guest);
  guestsById.set(guest.guestId, guest);
  return { ...guest, token };
}

/** The guest this token belongs to, or undefined if the token is unknown. */
export function findGuestByToken(token: string): Guest | undefined {
  return guestsByToken.get(token);
}

/** The guest with this id, or undefined. */
export function findGuestById(guestId: string): Guest | undefined {
  return guestsById.get(guestId);
}

/** Forget every guest. For tests only. */
export function clearGuests(): void {
  guestsByToken.clear();
  guestsById.clear();
}
