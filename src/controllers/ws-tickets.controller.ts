/** WebSocket tickets (GitHub issue #99): see services/ws-tickets.service.ts. */
import type { RequestHandler } from 'express';
import { getPlayer, getSessionExpiresAt } from '../middlewares/require-player.js';
import * as gamesService from '../services/games.service.js';
import { issueTicket } from '../services/ws-tickets.service.js';
import { wsTicketSchema } from '../validators/games.validators.js';

/**
 * POST /ws-tickets { gameId } → 201 { ticket, expiresAt }: connect within 30 s to
 * /ws/games/<gameId>?ticket=<ticket>. 404 GAME_NOT_FOUND, 403 NOT_A_PLAYER, 429 RATE_LIMITED.
 */
export const createWsTicket: RequestHandler = (req, res) => {
  const { gameId } = wsTicketSchema.parse(req.body);
  const player = getPlayer(res);
  gamesService.verifyPlayerInGame(gameId, player.playerId);
  res.status(201).json(issueTicket(player, gameId, getSessionExpiresAt(res)));
};
