/**
 * Short, shareable game ids such as "k7Fq2xPa".
 *
 * The alphabet leaves out characters that are easy to mix up when read aloud or copied by
 * hand: 0/O/o, 1/I/l. That leaves 55 characters; 55^8 ≈ 83 trillion possible ids, so
 * guessing someone's game id is not realistic.
 */
import { randomInt } from 'node:crypto';

export const GAME_ID_ALPHABET = '23456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnpqrstuvwxyz';
export const GAME_ID_LENGTH = 8;

/** Matches a well-formed game id (used to validate URLs before looking anything up). */
export const GAME_ID_PATTERN = new RegExp(`^[${GAME_ID_ALPHABET}]{${GAME_ID_LENGTH}}$`);

/** A new random game id. randomInt uses a cryptographically secure generator. */
export function generateGameId(): string {
  let id = '';
  for (let i = 0; i < GAME_ID_LENGTH; i++) {
    id += GAME_ID_ALPHABET[randomInt(GAME_ID_ALPHABET.length)];
  }
  return id;
}
