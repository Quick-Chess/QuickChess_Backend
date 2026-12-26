/**
 * Root router — THE list of every resource the API serves. Reading this file tells you every
 * top-level URL of the API.
 *
 * Each routes file maps HTTP method + path → (middleware →) controller function. Nothing
 * else: no logic, no responses. Paths there are RELATIVE to where the router is mounted
 * below, so in health.routes.ts '/' is GET /health and '/ready' is GET /health/ready.
 */
import { Router } from 'express';
import { adminRoutes } from './admin.routes.js';
import { appRoutes } from './app.routes.js';
import { botsRoutes } from './bots.routes.js';
import { gamesRoutes } from './games.routes.js';
import { healthRoutes } from './health.routes.js';
import { insightsRoutes } from './insights.routes.js';
import { meRoutes } from './me.routes.js';
import { playersRoutes, publicGamesRoutes } from './players.routes.js';

export const router: Router = Router();

router.use('/health', healthRoutes);
router.use('/app', appRoutes); // the mobile apps: which versions are served
router.use('/games', gamesRoutes);
router.use('/bots', botsRoutes); // games against the computer: what can be played (#62)
router.use('/me', meRoutes);
router.use('/players', playersRoutes); // profiles: the record and public games (#202)
router.use('/public-games', publicGamesRoutes); // a public game's replay (#202)
router.use('/insights', insightsRoutes); // how QuickChess is doing (logged-in players)
router.use('/admin', adminRoutes); // the admin dashboard
