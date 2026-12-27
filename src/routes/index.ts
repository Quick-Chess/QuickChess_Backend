/**
 * Root router — THE list of every resource the API serves. Reading this file tells you every
 * top-level URL of the API.
 *
 * Each routes file maps HTTP method + path → (middleware →) controller function. Nothing
 * else: no logic, no responses. Paths there are RELATIVE to where the router is mounted
 * below, so in health.routes.ts '/' is GET /health and '/ready' is GET /health/ready.
 */
import { Router } from 'express';
import { adminRouter } from './admin.routes.js';
import { appRouter } from './app.routes.js';
import { botsRouter } from './bots.routes.js';
import { gamesRouter } from './games.routes.js';
import { healthRouter } from './health.routes.js';
import { insightsRouter } from './insights.routes.js';
import { meRouter } from './me.routes.js';
import { playersRouter, publicGamesRouter } from './players.routes.js';

export const apiRouter: Router = Router();

apiRouter.use('/health', healthRouter);
apiRouter.use('/app', appRouter); // the mobile apps: which versions are served
apiRouter.use('/games', gamesRouter);
apiRouter.use('/bots', botsRouter); // games against the computer: what can be played (#62)
apiRouter.use('/me', meRouter);
apiRouter.use('/players', playersRouter); // profiles: the record and public games (#202)
apiRouter.use('/public-games', publicGamesRouter); // a public game's replay (#202)
apiRouter.use('/insights', insightsRouter); // how QuickChess is doing (logged-in players)
apiRouter.use('/admin', adminRouter); // the admin dashboard
