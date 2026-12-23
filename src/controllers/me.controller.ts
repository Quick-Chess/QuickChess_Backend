/**
 * "Me" controllers (HTTP layer): the logged-in user's own account, games and stats.
 * Validate the input, call the service, send the response.
 */
import type { RequestHandler } from 'express';
import { getPlayer } from '../middlewares/require-player.js';
import * as authService from '../services/auth.service.js';
import * as gameRecordsService from '../services/game-records.service.js';
import * as gamesService from '../services/games.service.js';
import { gameIdSchema, pastGamesSchema, statsSchema } from '../validators/games.validators.js';

/**
 * GET /me (logged in) → 200 { user: { username, email, createdAt } }
 * The browser calls it on page load to find out whether it is still logged in (401 → no).
 */
export const getMe: RequestHandler = async (_req, res) => {
  res.json({ user: await authService.getUser(getPlayer(res).playerId) });
};

/**
 * GET /me/games (logged in) → 200 [GameSummary, …], newest first:
 * your games waiting for an opponent or in progress. Finished ones: GET /me/past-games.
 */
export const listMyCurrentGames: RequestHandler = (_req, res) => {
  res.json(gamesService.listCurrentGamesOf(getPlayer(res).playerId));
};

/**
 * GET /me/stats?opponent=human|bot (logged in; default human)
 * → 200 { played, wins, losses, draws } over the account's saved games against people or the
 * computer (#62). Aborted and assisted games don't count. 400 VALIDATION_ERROR for another value.
 */
export const getMyStats: RequestHandler = async (req, res) => {
  const { opponent } = statsSchema.parse(req.query);
  res.json(await gameRecordsService.getPlayerStats(getPlayer(res), opponent));
};

/**
 * GET /me/past-games?result=all|win|loss|draw&opponent=all|human|bot&page=1 (logged in)
 * → 200 { games, page, pageSize, total, totalPages }, newest first.
 * 400 VALIDATION_ERROR for an unknown `result` or a bad `page`.
 */
export const listPastGames: RequestHandler = async (req, res) => {
  const { result, opponent, page } = pastGamesSchema.parse(req.query);
  res.json(await gameRecordsService.listPastGames(getPlayer(res), { result, opponent, page }));
};

/**
 * GET /me/past-games/:id (logged in)
 * → 200 the saved game with its moves.
 * 404 GAME_NOT_FOUND if there is none, or the account didn't play in it.
 */
export const getPastGame: RequestHandler = async (req, res) => {
  const { id: gameId } = gameIdSchema.parse(req.params);
  res.json(await gameRecordsService.getPastGame(getPlayer(res), gameId));
};
