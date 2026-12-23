import { Router } from 'express';
import { getBots } from '../controllers/bots.controller.js';

/** Games against the computer (GitHub issue #62). Starting one: POST /games/bot. */
export const botsRoutes: Router = Router();

botsRoutes.get('/', getBots); // public: the levels, custom ranges, and whether bot games are on
