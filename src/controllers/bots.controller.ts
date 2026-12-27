/**
 * Bot games controllers (HTTP layer, GitHub issue #62): validate the input, call the service,
 * send the response.
 */
import type { RequestHandler } from 'express';
import { AppError } from '../lib/errors/index.js';
import { getPlayer } from '../middlewares/require-player.js';
import * as botsService from '../services/bots.service.js';
import { getGameViewForPlayer } from '../services/game-manager.js';
import { buildCreateBotGameSchema } from '../validators/bots.validators.js';

/** How long a browser should wait before trying again after 503 BOT_BUSY. */
export const BOT_BUSY_RETRY_AFTER_SECONDS = 30;

/**
 * GET /bots (public) → 200 BotCatalogue: whether bot games are on, the engine's name, the 8
 * levels, the custom ranges and the time controls. Cached 5 minutes (30 s while unavailable,
 * so a server that has just been switched on is seen soon).
 */
export const getBotsHandler: RequestHandler = async (_req, res) => {
  const catalogue = await botsService.getBotCatalogue();
  res.setHeader('Cache-Control', `public, max-age=${catalogue.enabled ? 300 : 30}`);
  res.json(catalogue);
};

/**
 * POST /games/bot { level } | { elo, thinkMs? }, color?, timeControl? (logged in)
 * → 201 { ...game, yourColor }: an active game against the computer.
 *   400 VALIDATION_ERROR  a bad level, elo, thinkMs, color or time control
 *   409 GAME_IN_PROGRESS  you already have a game, against a person or the computer (#175;
 *                         details: { gameId, status })
 *   503 BOT_UNAVAILABLE   bot games are off, or the engine can't run
 *   503 TOO_MANY_LIVE_GAMES  the server already holds MAX_LIVE_GAMES games
 *   503 BOT_BUSY          MAX_BOT_GAMES bot games are being played (Retry-After: 30)
 */
export const createBotGameHandler: RequestHandler = async (req, res) => {
  const player = getPlayer(res);
  try {
    const info = await botsService.requireBotEngine();
    const schema = buildCreateBotGameSchema(botsService.strengthLimitsOf(info));
    const input = schema.parse(req.body ?? {});
    const game = botsService.startBotGame(player, input, info);
    res.status(201).json(getGameViewForPlayer(game, player.playerId));
  } catch (error) {
    if (error instanceof AppError && error.code === 'BOT_BUSY') {
      res.setHeader('Retry-After', String(BOT_BUSY_RETRY_AFTER_SECONDS));
    }
    throw error;
  }
};
