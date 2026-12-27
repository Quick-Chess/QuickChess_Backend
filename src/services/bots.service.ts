/**
 * Games against the computer, as the API offers them (GitHub issue #62): the catalogue
 * (GET /bots) and starting a bot game (POST /games/bot).
 *
 * Bot games are on when BOT_GAMES_ENABLED is true AND the engine can run. The engine reports
 * its name and Elo range in its handshake, so the first call starts a process if none is
 * running (Engine.warmUp); server.ts does that at startup too.
 *
 * The game itself is created by the game manager (gameManager.createBotGame, which checks the per-player
 * limit and the server's capacity) and played by bot-player.service.ts.
 */
import { env } from '../config/env.js';
import {
  approxEloOf,
  BOT_CHARACTERS,
  BOT_LEVELS,
  characterOfLevel,
  CUSTOM_CHARACTER_ID,
  CUSTOM_THINK_MS,
  findCharacter,
  getEngine,
  resolveBotStrength,
  type EngineInfo,
  type StrengthLimits,
} from '../engine/index.js';
import { HINTS_PER_GAME } from '../game/clock.js';
import { DEFAULT_TIME_CONTROL, type Game, type Player, type TimeControl } from '../game/types.js';
import { ServiceUnavailableError } from '../lib/errors/index.js';
import { logger as rootLogger } from '../lib/logger/index.js';
import type { CreateBotGameInput } from '../validators/bots.validators.js';
import { gameManager } from './game-manager.js';

const logger = rootLogger.child({ service: 'bots' });

/** GET /bots: everything the bot setup screen shows. */
export interface BotCatalogue {
  /** Can a bot game be started right now? */
  enabled: boolean;
  /** The engine's own name and version, e.g. "Stockfish 17"; null when unavailable. */
  engine: { name: string } | null;
  /**
   * The named opponents (#141): one per level, then the custom strength (level null). Choose one
   * with POST /games/bot { characterId }; the custom one with { elo, thinkMs? }.
   */
  characters: CharacterView[];
  /** The bare levels: kept for one release, for apps from before characters. */
  levels: { level: number; name: string; approxElo: number | null; description: string }[];
  /** The custom strength's ranges; null when unavailable (the Elo range is the engine's). */
  custom: {
    eloMin: number;
    eloMax: number;
    thinkMsMin: number;
    thinkMsMax: number;
    thinkMsDefault: number;
  } | null;
  /** The time controls a bot game may use (10+0 only for now). */
  timeControls: TimeControl[];
  /** Hints a player may ask for in each bot game (#142). */
  hintsPerGame: number;
}

/** A character as the setup screen shows it (no engine settings or tolerances). */
export interface CharacterView {
  id: string;
  name: string;
  level: number | null;
  approxElo: number | null;
  style: string;
  tagline: string;
  bio: string;
  avatarKey: string;
}

const CHARACTERS: CharacterView[] = BOT_CHARACTERS.map((character) => ({
  id: character.id,
  name: character.name,
  level: character.level,
  approxElo: approxEloOf(character),
  style: character.style,
  tagline: character.tagline,
  bio: character.bio,
  avatarKey: character.avatarKey,
}));

/** The levels as the setup screen lists them (no engine settings). */
const LEVELS = BOT_LEVELS.map(({ level, name, approxElo, description }) => ({
  level,
  name,
  approxElo,
  description,
}));

/** Tests switch bot games on and off; undefined = BOT_GAMES_ENABLED. */
let enabledOverride: boolean | undefined;

export function setBotGamesEnabled(enabled: boolean | undefined): void {
  enabledOverride = enabled;
}

/** BOT_GAMES_ENABLED, unless a test switched it (setBotGamesEnabled). */
export const areBotGamesOn = (): boolean => enabledOverride ?? env.BOT_GAMES_ENABLED;

/**
 * What the engine says about itself, if bot games can be played now; otherwise
 * 503 BOT_UNAVAILABLE (switched off, or the engine can't run: not installed, crashing).
 */
export async function requireBotEngine(): Promise<EngineInfo> {
  if (!areBotGamesOn()) {
    throw new ServiceUnavailableError('Games against the computer are not available yet', {
      code: 'BOT_UNAVAILABLE',
    });
  }
  const engine = getEngine();
  const { state, reason, info } = engine.status();
  try {
    if (state === 'unavailable') throw new Error(reason ?? 'unavailable');
    return info ?? (await engine.warmUp());
  } catch (error) {
    logger.warn('bot games unavailable: the engine cannot run', {
      reason: error instanceof Error ? error.message : String(error),
    });
    throw new ServiceUnavailableError('The computer is not available right now. Try again later.', {
      code: 'BOT_UNAVAILABLE',
    });
  }
}

/** The limits a player's strength request is checked against (validators/bots.validators.ts). */
export function strengthLimitsOf(info: EngineInfo): StrengthLimits {
  return { eloRange: info.elo, maxMovetimeMs: env.BOT_MAX_MOVETIME_MS };
}

export async function getBotCatalogue(): Promise<BotCatalogue> {
  const info = await requireBotEngine().catch(() => undefined);
  return {
    enabled: info !== undefined,
    engine: info ? { name: info.name } : null,
    characters: CHARACTERS,
    levels: LEVELS,
    custom: info?.elo
      ? {
          eloMin: info.elo.min,
          eloMax: info.elo.max,
          thinkMsMin: CUSTOM_THINK_MS.min,
          thinkMsMax: env.BOT_MAX_MOVETIME_MS,
          thinkMsDefault: Math.min(CUSTOM_THINK_MS.default, env.BOT_MAX_MOVETIME_MS),
        }
      : null,
    timeControls: [DEFAULT_TIME_CONTROL],
    hintsPerGame: HINTS_PER_GAME,
  };
}

/**
 * Start a bot game with a checked request (the caller ran requireBotEngine and the schema).
 * The game is active at once; if the bot is White, its first search starts now.
 */
export function startBotGame(player: Player, input: CreateBotGameInput, info: EngineInfo): Game {
  // A character plays its level; a bare level plays as that level's character.
  const level =
    input.characterId !== undefined ? findCharacter(input.characterId)?.level : input.level;
  const request =
    level !== undefined && level !== null
      ? { level }
      : { elo: input.elo!, ...(input.thinkMs !== undefined && { thinkMs: input.thinkMs }) };
  const strength = resolveBotStrength(request, strengthLimitsOf(info));
  const characterId =
    strength.level !== null ? (characterOfLevel(strength.level)?.id ?? null) : CUSTOM_CHARACTER_ID;
  return gameManager.createBotGame(
    player,
    input.color,
    strength,
    info.name,
    characterId,
    input.visibility,
  );
}
