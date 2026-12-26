import { Router } from 'express';
import {
  getPlayerProfile,
  getPublicGame,
  listPlayerPublicGames,
} from '../controllers/players.controller.js';
import { limitRequests } from '../middlewares/limit-requests.js';
import { requirePlayer } from '../middlewares/require-player.js';

/**
 * Public games and player profiles (GitHub issue #202): signed-in players only (the guard is on
 * the routers, #188), and at most 60 requests a minute per player across all of them, so nobody
 * downloads every profile (#189). One count: the same middleware on both routers.
 */
const limit = limitRequests({ limit: 60, windowMs: 60_000, key: 'player' });

export const playersRoutes: Router = Router();
playersRoutes.use(requirePlayer, limit);
playersRoutes.get('/:username', getPlayerProfile); // joined date and the record
playersRoutes.get('/:username/public-games', listPlayerPublicGames); // newest first, by cursor

export const publicGamesRoutes: Router = Router();
publicGamesRoutes.use(requirePlayer, limit);
publicGamesRoutes.get('/:id', getPublicGame); // a public game's replay, without analysis
