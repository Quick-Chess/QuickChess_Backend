/**
 * Bot monitoring (GitHub issue #95): this server's live numbers about games against the computer,
 * for the admin's live stats (GET /admin/live → `bots`) and the alerts in #76.
 *
 *   - the engine: state, version, processes busy, the queue, restarts (from Engine.status());
 *   - the queue wait and search time of the bot's moves in the last 5 minutes (average, p95);
 *   - bot games started and aborted in the last 24 hours, by level, character and cause.
 *
 * Memory only, like the rest of /admin/live: the numbers start again at a restart. Counts only:
 * no player ids or names are kept. The numbers over days come from the saved games instead
 * (services/bot-stats.service.ts, GET /admin/bots).
 */
import { env } from '../config/env.js';
import { getEngine } from '../engine/index.js';
import type { AbortCause, Game } from '../game/types.js';
import { areBotGamesOn } from './bots.service.js';
import { onGameRemoved, onGameUpdated } from './game-events.js';
import { gameManager } from './game-manager.js';
import { percentile } from './insights/live-metrics.js';

export const MOVES_WINDOW_MS = 5 * 60_000;
export const GAMES_WINDOW_MS = 24 * 60 * 60_000;
/** A bot move that waited longer than this for a free engine is logged as a warning. */
export const SLOW_QUEUE_WAIT_MS = 1_000;

/** Key for a custom-Elo game (no level) and for a game without a named character. */
export const CUSTOM_LEVEL = 'custom';
export const NO_CHARACTER = 'none';

interface MoveSample {
  at: number;
  waitedMs: number;
  searchMs: number;
}
interface StartedGame {
  at: number;
  level: string;
  characterId: string;
}
interface AbortedGame {
  at: number;
  cause: AbortCause;
}

let moves: MoveSample[] = [];
let started: StartedGame[] = [];
let aborted: AbortedGame[] = [];
/** Bot games counted as started and not yet ended: each is counted once, and its end once. */
const counted = new Set<string>();

/** Over the last 5 minutes' bot moves; null without moves. */
export interface TimingNumbers {
  averageMs: number | null;
  p95Ms: number | null;
}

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
  last5m: { moves: number; queueWait: TimingNumbers; search: TimingNumbers };
  last24h: {
    started: number;
    /** By level ("1"–"8", or "custom" for a chosen Elo). */
    startedByLevel: Record<string, number>;
    /** By character id ("none" without one). */
    startedByCharacter: Record<string, number>;
    aborted: number;
    abortedByCause: Record<AbortCause, number>;
  };
}

/** The bot answered a move (bot-player.service.ts): its queue wait and search time. */
export function recordBotMove(sample: { waitedMs: number; searchMs: number }, now = Date.now()) {
  moves.push({ at: now, waitedMs: sample.waitedMs, searchMs: sample.searchMs });
  prune(now);
}

/** Every game update: a bot game is counted when first seen active, and again if aborted. */
export function recordGameUpdate(game: Game, now = Date.now()): void {
  const { bot } = game;
  if (!bot) return;
  if (game.status === 'active' && !counted.has(game.gameId)) {
    counted.add(game.gameId);
    started.push({
      at: now,
      level: bot.strength.level === null ? CUSTOM_LEVEL : String(bot.strength.level),
      characterId: bot.characterId ?? NO_CHARACTER,
    });
  } else if (game.status === 'finished' && counted.delete(game.gameId)) {
    const cause = game.result?.reason === 'aborted' ? game.result.abortedBecause : undefined;
    if (cause) aborted.push({ at: now, cause });
  }
  prune(now);
}

/**
 * The numbers for GET /admin/live. `searching` = bot-player.service.ts getPendingBotSearches()
 * (passed in: the bot player imports this module).
 */
export function readBotLiveStats(searching: number, now = Date.now()): BotLiveStats {
  prune(now);
  const status = getEngine().status();
  const recentMoves = moves.filter((m) => m.at > now - MOVES_WINDOW_MS);
  const abortedByCause: Record<AbortCause, number> = { engine_failure: 0, no_first_move: 0 };
  for (const game of aborted) abortedByCause[game.cause]++;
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
    last5m: {
      moves: recentMoves.length,
      queueWait: timing(recentMoves.map((m) => m.waitedMs)),
      search: timing(recentMoves.map((m) => m.searchMs)),
    },
    last24h: {
      started: started.length,
      startedByLevel: countBy(started.map((g) => g.level)),
      startedByCharacter: countBy(started.map((g) => g.characterId)),
      aborted: aborted.length,
      abortedByCause,
    },
  };
}

/** At startup (server.ts): count bot games as they start and end. Returns the stop function. */
export function startBotMonitoring(): () => void {
  const stopUpdates = onGameUpdated((game) => recordGameUpdate(game));
  // A game removed without finishing (e.g. at shutdown) must not stay in `counted`.
  const stopRemovals = onGameRemoved((gameId) => counted.delete(gameId));
  return () => {
    stopUpdates();
    stopRemovals();
  };
}

/** Forget everything. For tests. */
export function clearBotMonitoring(): void {
  moves = [];
  started = [];
  aborted = [];
  counted.clear();
}

function timing(values: number[]): TimingNumbers {
  if (values.length === 0) return { averageMs: null, p95Ms: null };
  const sorted = [...values].sort((a, b) => a - b);
  const average = sorted.reduce((sum, value) => sum + value, 0) / sorted.length;
  return { averageMs: Math.round(average), p95Ms: percentile(sorted, 0.95) };
}

function countBy(keys: string[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const key of keys) counts[key] = (counts[key] ?? 0) + 1;
  return counts;
}

/** Drop what is older than its window, so memory stays bounded. */
function prune(now: number): void {
  if (moves[0] && moves[0].at <= now - MOVES_WINDOW_MS) {
    moves = moves.filter((m) => m.at > now - MOVES_WINDOW_MS);
  }
  if (started[0] && started[0].at <= now - GAMES_WINDOW_MS) {
    started = started.filter((g) => g.at > now - GAMES_WINDOW_MS);
  }
  if (aborted[0] && aborted[0].at <= now - GAMES_WINDOW_MS) {
    aborted = aborted.filter((g) => g.at > now - GAMES_WINDOW_MS);
  }
}
