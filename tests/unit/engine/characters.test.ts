/** The bot characters (GitHub issue #141): one per level, their styles, and the lookups. */
import { describe, expect, it } from '@jest/globals';
import {
  approxEloOf,
  BOT_CHARACTERS,
  BOT_STYLES,
  characterOfLevel,
  CUSTOM_CHARACTER_ID,
  findCharacter,
  LEVEL_CHARACTER_IDS,
} from '../../../src/engine/characters.js';
import { BOT_LEVELS, resolveBotStrength } from '../../../src/engine/strength.js';

const LIMITS = { eloRange: { min: 1320, max: 3190 }, maxMovetimeMs: 1_500 };

describe('BOT_CHARACTERS', () => {
  it('one character per level 1–8, then the custom strength; ids and names unique', () => {
    expect(BOT_CHARACTERS.map(({ level }) => level)).toEqual([1, 2, 3, 4, 5, 6, 7, 8, null]);
    expect(new Set(BOT_CHARACTERS.map(({ id }) => id)).size).toBe(BOT_CHARACTERS.length);
    expect(new Set(BOT_CHARACTERS.map(({ name }) => name)).size).toBe(BOT_CHARACTERS.length);
    expect(BOT_CHARACTERS.at(-1)!.id).toBe(CUSTOM_CHARACTER_ID);
    expect(Object.isFrozen(BOT_CHARACTERS)).toBe(true);
  });

  it('every character has text to show, a known style and an artwork key', () => {
    for (const character of BOT_CHARACTERS) {
      expect(character.id).toMatch(/^[a-z]+$/);
      expect(character.tagline.length).toBeGreaterThan(0);
      // Two sentences.
      expect(character.bio.match(/[.!?](\s|$)/g)).toHaveLength(2);
      expect(BOT_STYLES).toContain(character.style);
      expect(character.avatarKey.length).toBeGreaterThan(0);
    }
  });

  it('each level character plays exactly its level’s limits', () => {
    for (const character of BOT_CHARACTERS.filter(({ level }) => level !== null)) {
      const level = BOT_LEVELS.find((candidate) => candidate.level === character.level)!;
      expect(resolveBotStrength({ level: character.level! }, LIMITS)).toMatchObject({
        level: level.level,
        elo: level.approxElo,
      });
      expect(approxEloOf(character)).toBe(level.approxElo);
    }
  });

  it('levels 1–6 have a tolerance that shrinks as they get stronger; 7–8 and custom have none', () => {
    const tolerances = BOT_CHARACTERS.slice(0, 6).map(({ toleranceCp }) => toleranceCp);
    expect(tolerances.every((cp) => cp > 0)).toBe(true);
    expect(tolerances).toEqual([...tolerances].sort((a, b) => b - a));
    for (const character of BOT_CHARACTERS.slice(6)) {
      expect(character.toleranceCp).toBe(0);
      expect(character.style).toBe('balanced');
    }
  });
});

describe('lookups', () => {
  it('findCharacter: by id; unknown, empty or null → undefined', () => {
    expect(findCharacter('pip')?.level).toBe(1);
    expect(findCharacter(CUSTOM_CHARACTER_ID)?.level).toBeNull();
    expect(findCharacter('retired-character')).toBeUndefined();
    expect(findCharacter('')).toBeUndefined();
    expect(findCharacter(null)).toBeUndefined();
    expect(findCharacter(undefined)).toBeUndefined();
  });

  it('characterOfLevel: 1–8; anything else → undefined', () => {
    for (const level of [1, 2, 3, 4, 5, 6, 7, 8])
      expect(characterOfLevel(level)?.level).toBe(level);
    expect(characterOfLevel(0)).toBeUndefined();
    expect(characterOfLevel(9)).toBeUndefined();
  });

  it('LEVEL_CHARACTER_IDS: the eight a player may choose (custom takes an Elo instead)', () => {
    expect(LEVEL_CHARACTER_IDS).toHaveLength(8);
    expect(LEVEL_CHARACTER_IDS).not.toContain(CUSTOM_CHARACTER_ID);
  });

  it('approxEloOf: null for the custom strength and full strength', () => {
    expect(approxEloOf(findCharacter(CUSTOM_CHARACTER_ID)!)).toBeNull();
    expect(approxEloOf(characterOfLevel(8)!)).toBeNull();
  });
});
