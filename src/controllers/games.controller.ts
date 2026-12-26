/**
 * Games controllers (HTTP layer): validate the input, call the service, send the response.
 *
 * Responses are the game itself plus `yourColor`, so the caller's page knows which side of the
 * board to show. Every route needs a signed-in player (games.routes.ts).
 */
import type { RequestHandler } from 'express';
import { getPlayer } from '../middlewares/require-player.js';
import * as gamesService from '../services/games.service.js';
import { createGameSchema, gameIdSchema } from '../validators/games.validators.js';

/**
 * POST /games { color? } (logged in) → 201 { ...game, yourColor }.
 * 409 GAME_IN_PROGRESS (you already have a game, #175), 503 TOO_MANY_LIVE_GAMES.
 */
export const createGame: RequestHandler = (req, res) => {
  const { color } = createGameSchema.parse(req.body);
  const player = getPlayer(res);

  const game = gamesService.createGame(player, color);
  res.status(201).json(gamesService.getGameViewForPlayer(game, player.playerId));
};

/**
 * POST /games/:id/join (logged in) → 200 { ...game, yourColor }.
 * Already a player in it → the same game, unchanged.
 * 404 GAME_NOT_FOUND, 409 GAME_IN_PROGRESS (you have another game, #175), 409 GAME_FULL (both
 * seats taken by others).
 */
export const joinGame: RequestHandler = (req, res) => {
  const { id: gameId } = gameIdSchema.parse(req.params);
  const player = getPlayer(res);

  const game = gamesService.joinGame(gameId, player);
  res.json(gamesService.getGameViewForPlayer(game, player.playerId));
};

/**
 * DELETE /games/:id (the creator only) → 204: cancel a game nobody has joined.
 * 404 GAME_NOT_FOUND (no such game, or not yours), 409 GAME_NOT_WAITING (someone already joined).
 */
export const cancelGame: RequestHandler = (req, res) => {
  const { id: gameId } = gameIdSchema.parse(req.params);
  gamesService.cancelWaitingGame(gameId, getPlayer(res).playerId);
  res.status(204).end();
};

/**
 * GET /games/:id (its players only, GitHub issue #188) → 200 { ...game, yourColor }.
 * 404 GAME_NOT_FOUND: never existed, cancelled, finished (a finished game is in past games), or
 * not one of its players: the same answer, so an id tells nobody else that a live game exists.
 */
export const getGame: RequestHandler = (req, res) => {
  const { id: gameId } = gameIdSchema.parse(req.params);
  const player = getPlayer(res);
  const { game } = gamesService.verifyPlayerInGame(gameId, player.playerId);
  res.json(gamesService.getGameViewForPlayer(game, player.playerId));
};
