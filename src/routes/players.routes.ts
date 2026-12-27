import { Router } from 'express';
import {
  getPlayerProfileHandler,
  getPublicGameHandler,
  listPlayerPublicGamesHandler,
} from '../controllers/players.controller.js';
import { limitRequests } from '../middlewares/limit-requests.js';
import { requirePlayer } from '../middlewares/require-player.js';

/**
 * Public games and player profiles (GitHub issue #202): signed-in players only (the guard is on
 * the routers, #188), and at most 60 requests a minute per player across all of them, so nobody
 * downloads every profile (#189). One count: the same middleware on both routers.
 */
const limit = limitRequests({ limit: 60, windowMs: 60_000, key: 'player' });

export const playersRouter: Router = Router();
playersRouter.use(requirePlayer, limit);
playersRouter.get('/:username', getPlayerProfileHandler); // joined date and the record
playersRouter.get('/:username/public-games', listPlayerPublicGamesHandler); // newest first, by cursor

export const publicGamesRouter: Router = Router();
publicGamesRouter.use(requirePlayer, limit);
publicGamesRouter.get('/:id', getPublicGameHandler); // a public game's replay, without analysis
