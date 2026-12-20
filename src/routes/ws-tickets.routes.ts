import { Router } from 'express';
import { createWsTicket } from '../controllers/ws-tickets.controller.js';
import { requirePlayer } from '../middlewares/require-player.js';

/** WebSocket tickets for the mobile apps (GitHub issue #99): they can't send cookies. */
export const wsTicketsRoutes: Router = Router();

wsTicketsRoutes.post('/', requirePlayer, createWsTicket); // a single-use, 30 s ticket for one game
