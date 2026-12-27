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
import { createGameSchema, gameIdSchema } from '../validators/games.validators.js';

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
 * POST /games/:id/join (logged in) → 200 { ...game, yourColor }.
 * Already a player in it → the same game, unchanged.
 * 404 GAME_NOT_FOUND, 409 GAME_IN_PROGRESS (you have another game, #175), 409 GAME_FULL (both
 * seats taken by others).
 */
export const joinGameHandler: RequestHandler = (req, res) => {
  const { id: gameId } = gameIdSchema.parse(req.params);
  const player = getPlayer(res);

  const game = gameManager.joinAsPlayer(gameId, player);
  res.json(getGameViewForPlayer(game, player.playerId));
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
