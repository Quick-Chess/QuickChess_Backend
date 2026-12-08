/**
 * Root router — THE list of every resource the API serves. Reading this file tells you every
 * top-level URL of the API.
 *
 * Each routes file maps HTTP method + path → (middleware →) controller function. Nothing
 * else: no logic, no responses. Paths there are RELATIVE to where the router is mounted
 * below, so in health.routes.ts '/' is GET /health and '/ready' is GET /health/ready.
 *
 * Adding a new resource (e.g. players):
 *   1. create  routes/players.routes.ts     (exports `playersRoutes`)
 *   2. add     import + one router.use(...) line below
 */
import { Router } from 'express';
import { authRoutes } from './auth.routes.js';
import { gamesRoutes } from './games.routes.js';
import { guestsRoutes } from './guests.routes.js';
import { healthRoutes } from './health.routes.js';
import { meRoutes } from './me.routes.js';

export const router: Router = Router();

router.use('/health', healthRoutes);
router.use('/auth', authRoutes);
router.use('/guests', guestsRoutes);
router.use('/games', gamesRoutes);
router.use('/me', meRoutes);
