/**
 * The computer as a player (GitHub issue #60): its seat id, its display name, and the token that
 * tells whether an engine answer still fits the game.
 *
 * Pure: no engine, no game service.
 */
import { CUSTOM_CHARACTER_ID, findCharacter } from '../engine/characters.js';
import type { BotStrength } from '../engine/strength.js';
import type { BotSettings, BotView, Game, Player } from './types.js';

/**
 * The bot seat's player id. Account ids are UUIDs (users.id is a uuid column) and a browser's
 * player id comes from its session, so nobody can act as the bot: only the bot loop
 * (services/bot-player.service.ts) passes this id to makeMove.
 */
export const BOT_PLAYER_ID = 'bot:stockfish';

/** The engine's public name, before the level. */
export const BOT_NAME = 'Stockfish';

/**
 * "Vera · Level 5" for a level's character (#141), "Stockfish · Level 5" without one, or
 * "Stockfish · 1800" for a custom Elo.
 */
export function botDisplayName(strength: BotStrength, characterId: string | null = null): string {
  const character = characterId === CUSTOM_CHARACTER_ID ? undefined : findCharacter(characterId);
  if (strength.level !== null) return `${character?.name ?? BOT_NAME} · Level ${strength.level}`;
  return `${BOT_NAME} · ${strength.elo}`; // a custom strength always has an Elo
}

/** The bot as a seat in the game. */
export function botPlayer(strength: BotStrength, characterId: string | null = null): Player {
  return { playerId: BOT_PLAYER_ID, name: botDisplayName(strength, characterId) };
}

export const isBotPlayerId = (playerId: string | null | undefined): boolean =>
  playerId === BOT_PLAYER_ID;

/** What browsers may know about the bot. */
export function buildBotView(bot: BotSettings | null): BotView | null {
  if (!bot) return null;
  return {
    color: bot.color,
    name: botDisplayName(bot.strength, bot.characterId),
    level: bot.strength.level,
    elo: bot.strength.elo,
    characterId: bot.characterId,
  };
}

/**
 * Identifies the position an engine search was asked for: the number of moves played and the
 * takeback generation. A takeback can bring the move count back to an earlier value, so the
 * count alone is not enough. An answer whose token no longer matches the game is dropped.
 */
export function botMoveToken(game: Pick<Game, 'moves' | 'takebacks'>): string {
  return `${game.moves.length}:${game.takebacks}`;
}

/**
 * A game needs one real player (GitHub issue #166): never computer against computer.
 *   - at most one seat is the computer (BOT_PLAYER_ID);
 *   - with `bot` set, it is the seat `bot.color` names, and the other seat holds a real player;
 *   - without `bot`, no seat is the computer (a game between two people; one seat may still be
 *     empty while it waits).
 * True by construction today; checked where games start and are saved, so a change that broke it
 * fails loudly instead of playing and saving such a game.
 */
export function hasOneRealPlayer(game: Pick<Game, 'white' | 'black' | 'bot'>): boolean {
  const whiteIsBot = isBotPlayerId(game.white?.playerId);
  const blackIsBot = isBotPlayerId(game.black?.playerId);
  if (!game.bot) return !whiteIsBot && !blackIsBot;
  const human = game.bot.color === 'white' ? game.black : game.white;
  const botSeatIsBot = game.bot.color === 'white' ? whiteIsBot : blackIsBot;
  return botSeatIsBot && human !== null && !isBotPlayerId(human.playerId);
}

/** Is it the bot's turn in an active bot game? */
export function isBotTurn(game: Game): boolean {
  return game.bot !== null && game.status === 'active' && game.turn === game.bot.color;
}
