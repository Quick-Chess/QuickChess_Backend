/**
 * The bot characters (GitHub issue #141): one named opponent per level, each with a playing
 * style, plus the custom strength. Our own originals: invented names, no real people and no other
 * product's characters. The frontend draws each one by `avatarKey` (frontend #127); the server
 * sends no images.
 *
 * Pure data and lookups. How a style picks a move is in style.ts; the levels' engine settings
 * stay in strength.ts (BOT_LEVELS), so a character only adds a face and a style to its level.
 */
import { BOT_LEVELS } from './strength.js';

/**
 * How a character chooses among moves of about the same value (style.ts):
 *   balanced   the engine's own choice
 *   aggressive checks, captures and pawns marching on the king
 *   solid      even trades, castling, and no pawn storms
 *   tactical   forcing moves: checks first, then captures
 *   positional quiet moves: no capture, no check
 */
export type BotStyle = 'balanced' | 'aggressive' | 'solid' | 'tactical' | 'positional';

export const BOT_STYLES: readonly BotStyle[] = Object.freeze([
  'balanced',
  'aggressive',
  'solid',
  'tactical',
  'positional',
]);

export interface BotCharacter {
  /** Stable: saved with each game (games.bot_character_id). Never reuse or rename one. */
  id: string;
  name: string;
  /** 1–8, or null for the custom strength. */
  level: number | null;
  tagline: string;
  /** Two sentences for the character's detail sheet. */
  bio: string;
  style: BotStyle;
  /** The frontend's artwork key. */
  avatarKey: string;
  /**
   * How far (centipawns) from the engine's own choice a styled move may be. 0 = always the
   * engine's choice (levels 7–8 and the custom strength: the style is only a label there).
   */
  toleranceCp: number;
}

/** The id of the custom strength's entry (an Elo and a think time instead of a level). */
export const CUSTOM_CHARACTER_ID = 'custom';

/**
 * Levels 1–8, then the custom strength. DRAFT names, taglines and bios: agreed with the product
 * owner in the pull request before merging.
 */
export const BOT_CHARACTERS: readonly BotCharacter[] = Object.freeze([
  {
    id: 'pip',
    name: 'Pip',
    level: 1,
    tagline: 'All attack, no plan.',
    bio: 'Pip has just learned how the pieces move and wants to use all of them at once. Every piece looks like an invitation to charge.',
    style: 'aggressive',
    avatarKey: 'pip',
    toleranceCp: 60,
  },
  {
    id: 'bramble',
    name: 'Bramble',
    level: 2,
    tagline: 'Slow, steady, and in no hurry.',
    bio: 'Bramble likes to tuck the king away and swap pieces whenever it can. A quiet game suits Bramble just fine.',
    style: 'solid',
    avatarKey: 'bramble',
    toleranceCp: 50,
  },
  {
    id: 'juno',
    name: 'Juno',
    level: 3,
    tagline: 'Always looking for a trick.',
    bio: 'Juno loves checks, forks and anything that forces your hand. Leave a piece loose and Juno will notice.',
    style: 'tactical',
    avatarKey: 'juno',
    toleranceCp: 40,
  },
  {
    id: 'ferris',
    name: 'Ferris',
    level: 4,
    tagline: 'Good squares first, fireworks later.',
    bio: 'Ferris improves one piece at a time and rarely rushes. Expect a slow squeeze rather than a sudden attack.',
    style: 'positional',
    avatarKey: 'ferris',
    toleranceCp: 30,
  },
  {
    id: 'vera',
    name: 'Vera',
    level: 5,
    tagline: 'Straight for your king.',
    bio: 'Vera pushes pawns at your castle and throws pieces into the attack. Defend well and the attack can run out of steam.',
    style: 'aggressive',
    avatarKey: 'vera',
    toleranceCp: 20,
  },
  {
    id: 'atlas',
    name: 'Atlas',
    level: 6,
    tagline: 'Hard to break down.',
    bio: 'Atlas keeps a safe king and trades into endgames it understands. You will need patience to find a way through.',
    style: 'solid',
    avatarKey: 'atlas',
    toleranceCp: 15,
  },
  {
    id: 'orion',
    name: 'Orion',
    level: 7,
    tagline: 'Master strength, few mistakes.',
    bio: 'Orion plays the strongest move it finds, every time. Beating Orion is a real achievement.',
    style: 'balanced',
    avatarKey: 'orion',
    toleranceCp: 0,
  },
  {
    id: 'zenith',
    name: 'Zenith',
    level: 8,
    tagline: 'The engine at full strength.',
    bio: 'Zenith is the engine with nothing held back, thinking as long as the server allows. Try it when you want to see perfect play.',
    style: 'balanced',
    avatarKey: 'zenith',
    toleranceCp: 0,
  },
  {
    id: CUSTOM_CHARACTER_ID,
    name: 'Custom',
    level: null,
    tagline: 'Pick the strength and think time yourself.',
    bio: 'Choose an exact Elo and how long the engine thinks per move. It always plays the move it finds best at that strength.',
    style: 'balanced',
    avatarKey: 'custom',
    toleranceCp: 0,
  },
] satisfies BotCharacter[]);

/** The character with this id, or undefined (an unknown or retired id). */
export function findCharacter(id: string | null | undefined): BotCharacter | undefined {
  return id ? BOT_CHARACTERS.find((character) => character.id === id) : undefined;
}

/** The character of a level (1–8); undefined outside 1–8. */
export function characterOfLevel(level: number): BotCharacter | undefined {
  return BOT_CHARACTERS.find((character) => character.level === level);
}

/** The ids a player may choose in POST /games/bot (the levels' characters; custom uses an Elo). */
export const LEVEL_CHARACTER_IDS: readonly string[] = Object.freeze(
  BOT_CHARACTERS.filter((character) => character.level !== null).map(({ id }) => id),
);

/** The approximate Elo shown for a character: its level's (null for full strength and custom). */
export function approxEloOf(character: BotCharacter): number | null {
  if (character.level === null) return null;
  return BOT_LEVELS.find(({ level }) => level === character.level)?.approxElo ?? null;
}
