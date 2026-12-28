/**
 * Bot monitoring (GitHub issue #95): this server's live numbers about games against the computer,
 * for the admin's live stats (GET /admin/live → `bots`) and the alerts in #76.
 *
 *   - the engine: state, version, processes busy, the queue, restarts (from Engine.status());
 *   - bot games started in the last 24 hours, by level and character, and how many were aborted
 *     (#234: read when asked, from the saved games plus the ones being played now).
 *
 * Nothing is kept in memory here (#234): each move's queue wait and search time are in the
 * 'bot move searched' log. Counts only: no player ids or names. The numbers over days: services/bot-stats.service.ts,
 * GET /admin/bots.
 */
import { env } from '../config/env.js';
import { getEngine } from '../engine/index.js';
import { getInsightsRepository } from '../repositories/insights.repository.js';
import { areBotGamesOn } from './bots.service.js';
import { gameManager } from './game-manager.js';

export const GAMES_WINDOW_MS = 24 * 60 * 60_000;
/** A bot move that waited longer than this for a free engine is logged as a warning. */
export const SLOW_QUEUE_WAIT_MS = 1_000;

/** Key for a custom-Elo game (no level) and for a game without a named character. */
export const CUSTOM_LEVEL = 'custom';
export const NO_CHARACTER = 'none';

export interface BotLiveStats {
  /** BOT_GAMES_ENABLED. */
  enabled: boolean;
  engine: {
    state: 'ready' | 'degraded' | 'unavailable';
    reason: string | null;
    kind: string;
    /** e.g. "Stockfish 17"; null until a process has started. */
    version: string | null;
    size: number;
    started: number;
    busy: number;
    queued: number;
    restartsLastMinute: number;
    restartsLast24h: number;
  };
  games: {
    active: number;
    /** MAX_BOT_GAMES: creating a bot game is refused (BOT_BUSY) once `active` reaches it. */
    maxBotGames: number;
    /** Bot moves being searched right now. */
    searching: number;
  };
  last24h: {
    started: number;
    /** By level ("1"–"8", or "custom" for a chosen Elo). */
    startedByLevel: Record<string, number>;
    /** By character id ("none" without one). */
    startedByCharacter: Record<string, number>;
    aborted: number;
  };
}

/**
 * The numbers for GET /admin/live. `searching` = bot-player.service.ts getPendingBotSearches()
 * (passed in: the bot player imports this module).
 */
export async function readBotLiveStats(searching: number, now = Date.now()): Promise<BotLiveStats> {
  const status = getEngine().status();
  const last24h = await countBotGamesSince(new Date(now - GAMES_WINDOW_MS));
  return {
    enabled: areBotGamesOn(),
    engine: {
      state: status.state,
      reason: status.reason ?? null,
      kind: status.kind,
      version: status.info?.name ?? null,
      size: status.size,
      started: status.started,
      busy: status.busy,
      queued: status.queued,
      restartsLastMinute: status.restartsLastMinute,
      restartsLast24h: status.restartsLast24h,
    },
    games: {
      active: gameManager.countActiveBotGames(),
      maxBotGames: env.MAX_BOT_GAMES,
      searching,
    },
    last24h,
  };
}

/**
 * Bot games started since `from` (#234): the saved ones (finished, aborted included) from the
 * database, plus those in memory not in it yet (#232 `savedToDb`: being played, or finished and
 * still being saved).
 */
async function countBotGamesSince(from: Date): Promise<BotLiveStats['last24h']> {
  const { byOpponent } = await getInsightsRepository().getBotGames(from, 0);
  const byLevel: Record<string, number> = {};
  const byCharacter: Record<string, number> = {};
  let started = 0;
  let aborted = 0;
  const add = (level: number | null, characterId: string | null, games: number) => {
    const levelKey = level === null ? CUSTOM_LEVEL : String(level);
    const characterKey = characterId ?? NO_CHARACTER;
    byLevel[levelKey] = (byLevel[levelKey] ?? 0) + games;
    byCharacter[characterKey] = (byCharacter[characterKey] ?? 0) + games;
    started += games;
  };
  for (const row of byOpponent) {
    add(row.level, row.characterId, row.games);
    aborted += row.aborted;
  }
  for (const game of gameManager.listBotGames()) {
    if (game.savedToDb || !game.startedAt || game.startedAt < from) continue;
    add(game.bot!.strength.level, game.bot!.characterId, 1);
    if (game.result?.reason === 'aborted') aborted += 1;
  }
  return { started, startedByLevel: byLevel, startedByCharacter: byCharacter, aborted };
}
