/**
 * "Me" controllers (HTTP layer): the logged-in user's own account, games and stats.
 * Validate the input, call the service, send the response.
 */
import type { RequestHandler } from 'express';
import { getPlayer, getSessionUser } from '../middlewares/require-player.js';
import * as gameRecordsService from '../services/game-records.service.js';
import { gameManager } from '../services/game-manager.js';
import { gameIdSchema, pastGamesSchema, statsSchema } from '../validators/games.validators.js';

/**
 * GET /me (logged in) → 200 { user: { username, email, emailVerified, createdAt } }
 * The browser calls it on page load to find out whether it is still logged in (401 → no). The
 * account comes with the session (GitHub issue #131), so no extra read.
 */
export const getMeHandler: RequestHandler = (_req, res) => {
  res.json({ user: getSessionUser(res) });
};

/**
 * GET /me/game (logged in) → 200 GameSummary or null: your game waiting for an opponent or in
 * progress (one at most, GitHub issue #175). Finished ones: GET /me/past-games.
 */
export const getMyCurrentGameHandler: RequestHandler = (_req, res) => {
  res.json(gameManager.getCurrentGameSummary(getPlayer(res).playerId));
};

/**
 * GET /me/stats?opponent=human|bot (logged in; default human)
 * → 200 { played, wins, losses, draws } over the account's saved games against people or the
 * computer (#62). Aborted and assisted games don't count. 400 VALIDATION_ERROR for another value.
 */
export const getMyStatsHandler: RequestHandler = async (req, res) => {
  const { opponent } = statsSchema.parse(req.query);
  res.json(await gameRecordsService.getPlayerStats(getPlayer(res), opponent));
};

/**
 * GET /me/past-games?result=all|win|loss|draw&opponent=all|human|bot&page=1 (logged in)
 * → 200 { games, page, pageSize, total, totalPages }, newest first.
 * 400 VALIDATION_ERROR for an unknown `result` or a bad `page`.
 */
export const listPastGamesHandler: RequestHandler = async (req, res) => {
  const { result, opponent, page } = pastGamesSchema.parse(req.query);
  res.json(await gameRecordsService.listPastGames(getPlayer(res), { result, opponent, page }));
};

/**
 * GET /me/past-games/:id (logged in)
 * → 200 the saved game with its moves.
 * 404 GAME_NOT_FOUND if there is none, or the account didn't play in it.
 */
export const getPastGameHandler: RequestHandler = async (req, res) => {
  const { id: gameId } = gameIdSchema.parse(req.params);
  res.json(await gameRecordsService.getPastGame(getPlayer(res), gameId));
};
