/**
 * Games controllers (HTTP layer): validate the input, call the service, send the response.
 *
 * Responses are the game itself. Create and join also add `yourColor`, so the caller's
 * page knows which side of the board to show.
 */
import type { RequestHandler } from 'express';
import { getPlayer } from '../middlewares/require-player.js';
import * as gamesService from '../services/games.service.js';
import { createGameSchema, gameIdSchema } from '../validators/games.validators.js';

/** POST /games { color? } (logged in) → 201 { ...game, yourColor } */
export const createGame: RequestHandler = (req, res) => {
  const { color } = createGameSchema.parse(req.body);
  const player = getPlayer(res);

  const game = gamesService.createGame(player, color);
  res.status(201).json(gamesService.getGameViewForPlayer(game, player.playerId));
};

/**
 * POST /games/:id/join (logged in) → 200 { ...game, yourColor }.
 * Already a player in it → the same game, unchanged.
 * 404 GAME_NOT_FOUND, 409 GAME_FULL (both seats taken by others).
 */
export const joinGame: RequestHandler = (req, res) => {
  const { id: gameId } = gameIdSchema.parse(req.params);
  const player = getPlayer(res);

  const game = gamesService.joinGame(gameId, player);
  res.json(gamesService.getGameViewForPlayer(game, player.playerId));
};

/**
 * DELETE /games/:id (the creator only) → 204: cancel a game nobody has joined.
 * 404 GAME_NOT_FOUND, 403 NOT_A_PLAYER, 409 GAME_NOT_WAITING (someone already joined).
 */
export const cancelGame: RequestHandler = (req, res) => {
  const { id: gameId } = gameIdSchema.parse(req.params);
  gamesService.cancelWaitingGame(gameId, getPlayer(res).playerId);
  res.status(204).end();
};

/**
 * GET /games/:id (public: anyone with the link may look) → 200 game.
 * 404 GAME_NOT_FOUND (never existed, cancelled, or finished: a finished game is in past games).
 */
export const getGame: RequestHandler = (req, res) => {
  const { id: gameId } = gameIdSchema.parse(req.params);
  res.json(gamesService.getGameView(gamesService.getGame(gameId)));
};
