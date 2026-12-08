/**
 * "Me" controllers (HTTP layer): the logged-in player's own games and stats, for whoever the
 * token belongs to. Validate the input, call the service, send the response.
 */
import type { RequestHandler } from 'express';
import { getPlayer } from '../middlewares/require-player.js';
import * as gameRecordsService from '../services/game-records.service.js';
import * as gamesService from '../services/games.service.js';
import * as playersService from '../services/players.service.js';
import { gameIdParams, pastGamesQuery } from '../validators/games.validators.js';

/**
 * GET /me (requires a guest or login token) → 200 who the token belongs to:
 *   { kind: 'user', user: { id, username, email, createdAt } }
 *   { kind: 'guest', guest: { guestId, name, createdAt } }
 * The browser calls it on page load to check a saved token (401 → the token is no good).
 */
export const getMe: RequestHandler = async (_req, res) => {
  res.json(await playersService.getProfile(getPlayer(res)));
};

/**
 * GET /me/games (requires a guest or login token) → 200 [GameSummary, …], newest first:
 * your games waiting for an opponent or in progress. Finished ones: GET /me/past-games.
 */
export const listMyCurrentGames: RequestHandler = (_req, res) => {
  res.json(gamesService.listCurrentGamesOf(getPlayer(res).playerId));
};

/**
 * GET /me/stats (requires a login token; a guest gets 403 ACCOUNT_REQUIRED)
 * → 200 { played, wins, losses, draws } over the account's saved games
 */
export const getMyStats: RequestHandler = async (_req, res) => {
  res.json(await gameRecordsService.getPlayerStats(getPlayer(res)));
};

/**
 * GET /me/past-games?result=all|win|loss|draw&page=1 (requires a login token; a guest gets
 * 403 ACCOUNT_REQUIRED) → 200 { games, page, pageSize, total, totalPages }, newest first.
 * 400 VALIDATION_ERROR for an unknown `result` or a bad `page`.
 */
export const listPastGames: RequestHandler = async (req, res) => {
  const { result, page } = pastGamesQuery.parse(req.query);
  res.json(await gameRecordsService.listPastGames(getPlayer(res), { result, page }));
};

/**
 * GET /me/past-games/:id (requires a login token; a guest gets 403 ACCOUNT_REQUIRED)
 * → 200 the saved game with its moves.
 * 404 GAME_NOT_FOUND if there is none, or the account didn't play in it.
 */
export const getPastGame: RequestHandler = async (req, res) => {
  const { id } = gameIdParams.parse(req.params);
  res.json(await gameRecordsService.getPastGame(getPlayer(res), id));
};
