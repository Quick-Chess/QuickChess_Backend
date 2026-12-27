import { Router } from 'express';
import { getBotsHandler } from '../controllers/bots.controller.js';

/** Games against the computer (GitHub issue #62). Starting one: POST /games/bot. */
export const botsRouter: Router = Router();

botsRouter.get('/', getBotsHandler); // public: the levels, custom ranges, and whether bot games are on
