/**
 * Games controllers (HTTP layer): validate the input, call the service, send the response.
 *
 * Responses are the game itself plus `yourColor`, so the caller's page knows which side of the
 * board to show. Every route needs a signed-in player (games.routes.ts).
 */
import type { RequestHandler } from 'express';
import { getPlayer } from '../middlewares/require-player.js';
import {
  gameManager,
  getGameViewForPlayer,
  getGameViewForSpectator,
  getGamePreview,
} from '../services/game-manager.js';
import {
  createGameSchema,
  gameIdSchema,
  spectateListSchema,
} from '../validators/games.validators.js';

/**
 * POST /games { color?, visibility? } (logged in) → 201 { ...game, role: 'player', yourColor }.
 * 409 GAME_IN_PROGRESS (you already have a game, #175), 503 TOO_MANY_LIVE_GAMES.
 */
export const createGameHandler: RequestHandler = (req, res) => {
  const { color, visibility } = createGameSchema.parse(req.body);
  const player = getPlayer(res);

  const game = gameManager.createGame(player, color, visibility);
  res.status(201).json(getGameViewForPlayer(game, player.playerId));
};

/**
 * POST /games/play (logged in, GitHub issue #242) → 201 { ...game, role: 'player', yourColor }:
 * matched with whoever was looking (the game is active), or a new search (`status: 'waiting'`,
 * `searchMsLeft`). 409 GAME_IN_PROGRESS (you already have a game, your own search too, #175),
 * 503 TOO_MANY_LIVE_GAMES (no slot for a new search).
 */
export const playHandler: RequestHandler = (_req, res) => {
  const player = getPlayer(res);
  const game = gameManager.play(player);
  res.status(201).json(getGameViewForPlayer(game, player.playerId));
};

/**
 * GET /games/spectate?waiting= (signed in, GitHub issue #243) → 200 { games: SpectateTile[] }: the
 * live games you may watch, most watched first, then (unless `waiting=false`) games waiting for
 * their second player, newest first; at most 100.
 */
export const spectateListHandler: RequestHandler = (req, res) => {
  const { waiting } = spectateListSchema.parse(req.query);
  res.json({ games: gameManager.listSpectatable(getPlayer(res).playerId, { waiting }) });
};

/**
 * DELETE /games/:id (the creator only) → 204: cancel a game nobody has joined.
 * 404 GAME_NOT_FOUND (no such game, or not yours), 409 GAME_NOT_WAITING (someone already joined).
 */
export const cancelGameHandler: RequestHandler = (req, res) => {
  const { id: gameId } = gameIdSchema.parse(req.params);
  gameManager.cancelWaitingGame(gameId, getPlayer(res).playerId);
  res.status(204).end();
};

/**
 * GET /games/:id (signed in) → 200, by who is asking (GitHub issues #188, #201):
 *   a player          { ...game, role: 'player', yourColor }
 *   anyone else, waiting game         a preview: { role: 'visitor', creator, creatorColor,
 *                                     timeControl, visibility, canJoin, canWatch }; no moves
 *                                     or clocks
 *   anyone else, public game played   { ...game, role: 'spectator', yourColor: null }
 * 403 GAME_PRIVATE: a private game being played, to anyone but its players.
 * 404 GAME_NOT_FOUND: never existed, cancelled, or finished (a finished game is in past games).
 */
export const getLiveGameHandler: RequestHandler = (req, res) => {
  const { id: gameId } = gameIdSchema.parse(req.params);
  const player = getPlayer(res);
  const access = gameManager.getAccess(gameId, player.playerId);
  switch (access.role) {
    case 'player':
      res.json(getGameViewForPlayer(access.game, player.playerId));
      return;
    case 'spectator':
      res.json(getGameViewForSpectator(access.game));
      return;
    case 'visitor':
      res.json(getGamePreview(access.game));
      return;
  }
};
