import { describe, expect, it } from '@jest/globals';
import {
  GAME_ID_ALPHABET,
  GAME_ID_LENGTH,
  GAME_ID_PATTERN,
  generateGameId,
} from '../../../src/game/game-id.js';

describe('generateGameId', () => {
  it('makes 8-character ids that match the pattern', () => {
    for (let i = 0; i < 200; i++) {
      const id = generateGameId();
      expect(id).toHaveLength(GAME_ID_LENGTH);
      expect(id).toMatch(GAME_ID_PATTERN);
    }
  });

  it('never uses look-alike characters (0 O o 1 I l)', () => {
    expect(GAME_ID_ALPHABET).not.toMatch(/[0Oo1Il]/);
  });

  it('produces different ids', () => {
    const ids = new Set(Array.from({ length: 1000 }, () => generateGameId()));
    expect(ids.size).toBe(1000);
  });
});
